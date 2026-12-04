use std::path::{Path, PathBuf};

use crate::kernel::file_transfer::{FileTransferError, OverwritePolicy};

pub(crate) fn local_safe_component(name: &str) -> Result<String, FileTransferError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(char::is_control)
        || name
            .chars()
            .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        || name.ends_with(' ')
        || name.ends_with('.')
    {
        return Err(FileTransferError::Other(format!(
            "远端文件名 '{}' 无法安全映射到本地路径",
            name
        )));
    }

    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0');
    if reserved {
        return Err(FileTransferError::Other(format!(
            "远端文件名 '{}' 是本地平台保留名称",
            name
        )));
    }

    Ok(name.to_string())
}

pub(crate) fn sibling_local_artifact(path: &Path, tag: &str) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "transfer".to_string());
    parent.join(format!(
        ".{}.tauterm-{}-{}",
        name,
        tag,
        uuid::Uuid::new_v4()
    ))
}

fn local_keep_both_candidate(path: &Path, index: u32) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let ext = path.extension().map(|e| e.to_string_lossy().to_string());
    let name = match ext {
        Some(ext) if !ext.is_empty() => format!("{} ({}).{}", stem, index, ext),
        _ => format!("{} ({})", stem, index),
    };
    parent.join(name)
}

pub(crate) async fn resolve_local_destination(
    requested: &Path,
    policy: OverwritePolicy,
) -> Result<Option<PathBuf>, String> {
    match tokio::fs::symlink_metadata(requested).await {
        Ok(meta) => match policy {
            OverwritePolicy::Replace if meta.is_dir() => {
                Err(format!("下载目标已存在且是目录: {}", requested.display()))
            }
            OverwritePolicy::Replace | OverwritePolicy::KeepBoth => {
                Ok(Some(requested.to_path_buf()))
            }
            OverwritePolicy::Skip => Ok(None),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Some(requested.to_path_buf())),
        Err(e) => Err(format!(
            "检查下载目标 '{}' 失败: {}",
            requested.display(),
            e
        )),
    }
}

async fn try_commit_local_noreplace(temp: &Path, candidate: &Path) -> Result<bool, String> {
    match tokio::fs::hard_link(temp, candidate).await {
        Ok(()) => {
            if let Err(e) = tokio::fs::remove_file(temp).await {
                log::warn!(
                    "本地无覆盖提交成功，但清理临时路径 '{}' 失败: {}",
                    temp.display(),
                    e
                );
            }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(format!(
            "无覆盖提交下载文件 '{}' 失败: {}",
            candidate.display(),
            e
        )),
    }
}

pub(crate) async fn commit_local_temp(
    temp: &Path,
    final_path: &Path,
    policy: OverwritePolicy,
) -> Result<Option<PathBuf>, String> {
    match policy {
        OverwritePolicy::Skip => {
            if try_commit_local_noreplace(temp, final_path).await? {
                Ok(Some(final_path.to_path_buf()))
            } else {
                Ok(None)
            }
        }
        OverwritePolicy::KeepBoth => {
            for index in 0..=9999 {
                let candidate = if index == 0 {
                    final_path.to_path_buf()
                } else {
                    local_keep_both_candidate(final_path, index)
                };
                if try_commit_local_noreplace(temp, &candidate).await? {
                    return Ok(Some(candidate));
                }
            }
            Err(format!(
                "无法为 '{}' 生成不冲突文件名",
                final_path.display()
            ))
        }
        // The staged file is a sibling of the destination. One rename leaves
        // the original in place until the filesystem commits the replacement.
        OverwritePolicy::Replace => tokio::fs::rename(temp, final_path)
            .await
            .map(|_| Some(final_path.to_path_buf()))
            .map_err(|e| format!("提交下载文件 '{}' 失败: {}", final_path.display(), e)),
    }
}

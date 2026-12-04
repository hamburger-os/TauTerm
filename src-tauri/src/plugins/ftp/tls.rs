use std::{path::Path, sync::Arc};

use base64::{engine::general_purpose::STANDARD, Engine};
use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct GeneratedIdentity {
    pub host: String,
    cert: String,
    key: String,
}

impl Drop for GeneratedIdentity {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

impl GeneratedIdentity {
    pub fn new(host: &str) -> Result<Self, String> {
        let material = rcgen::generate_simple_self_signed(vec![host.to_string()])
            .map_err(|error| format!("Could not generate FTPS certificate: {error}"))?;
        Ok(Self {
            host: host.into(),
            cert: STANDARD.encode(material.cert.der()),
            key: STANDARD.encode(material.signing_key.serialized_der()),
        })
    }

    pub fn material(&self) -> Result<ServerIdentity, String> {
        let cert = STANDARD
            .decode(&self.cert)
            .map_err(|error| error.to_string())?;
        let key = STANDARD
            .decode(&self.key)
            .map_err(|error| error.to_string())?;
        let cert = CertificateDer::from(cert);
        let mut identity =
            ServerIdentity::new(vec![cert.clone()], PrivatePkcs8KeyDer::from(key).into())?;
        identity.generated_certificate = Some(cert);
        Ok(identity)
    }
}

pub(super) struct ServerIdentity {
    pub config: Arc<rustls::ServerConfig>,
    pub public_pem: String,
    pub generated_certificate: Option<CertificateDer<'static>>,
}

fn pem_certs(path: &Path) -> Result<Vec<CertificateDer<'static>>, String> {
    let certs = CertificateDer::pem_file_iter(path)
        .map_err(|error| format!("Could not read FTPS certificate: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Invalid FTPS certificate PEM: {error}"))?;
    if certs.is_empty() {
        return Err("The selected file contains no certificates".into());
    }
    Ok(certs)
}

impl ServerIdentity {
    pub fn read(certificate: &Path, key: &Path) -> Result<Self, String> {
        let private = PrivateKeyDer::from_pem_file(key)
            .map_err(|error| format!("Could not read FTPS private key: {error}"))?;
        Self::new(pem_certs(certificate)?, private)
    }

    fn new(
        certs: Vec<CertificateDer<'static>>,
        key: PrivateKeyDer<'static>,
    ) -> Result<Self, String> {
        let mut public_pem = String::new();
        for cert in &certs {
            let (_, parsed) = x509_parser::parse_x509_certificate(cert)
                .map_err(|error| format!("Invalid FTPS certificate: {error}"))?;
            if !parsed.validity().is_valid() {
                return Err("FTPS certificate is expired or not yet valid".into());
            }
            public_pem.push_str("-----BEGIN CERTIFICATE-----\n");
            let encoded = STANDARD.encode(cert);
            for line in encoded.as_bytes().chunks(64) {
                public_pem.push_str(std::str::from_utf8(line).expect("base64 ASCII"));
                public_pem.push('\n');
            }
            public_pem.push_str("-----END CERTIFICATE-----\n");
        }
        let config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|error| format!("Invalid FTPS key or certificate: {error}"))?;
        Ok(Self {
            config: Arc::new(config),
            public_pem,
            generated_certificate: None,
        })
    }
}

pub(super) fn client_config(
    extra_ca: Option<&Path>,
    local_certificate: Option<CertificateDer<'static>>,
) -> Result<Arc<rustls::ClientConfig>, String> {
    let mut roots = rustls::RootCertStore::empty();
    if let Some(certificate) = local_certificate {
        roots
            .add(certificate)
            .map_err(|error| format!("Invalid local FTPS certificate: {error}"))?;
    } else {
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        if let Some(path) = extra_ca {
            for cert in pem_certs(path)? {
                roots
                    .add(cert)
                    .map_err(|error| format!("Invalid FTPS trust certificate: {error}"))?;
            }
        }
    }
    if roots.is_empty() {
        return Err("No trusted FTPS certificates are available".into());
    }
    let config = rustls::ClientConfig::builder_with_provider(
        rustls::crypto::ring::default_provider().into(),
    )
    .with_safe_default_protocol_versions()
    .map_err(|error| error.to_string())?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(Arc::new(config))
}

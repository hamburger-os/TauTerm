import { useTranslation } from "react-i18next";
import type { ProtocolType, TransferConfig } from "../../../types/transfer";
import { PROTOCOL_TYPES, PROTOCOL_REGISTRY } from "../../../types/transfer";

interface ProtocolSelectorProps {
  value: TransferConfig;
  onChange: (config: TransferConfig) => void;
}

/** 协议下拉选择器 */
export default function ProtocolSelector({
  value,
  onChange,
}: ProtocolSelectorProps) {
  const { t } = useTranslation();

  const handleChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const newProtocol = e.target.value as ProtocolType;
    const newConfig = PROTOCOL_REGISTRY[newProtocol].defaultConfig;
    onChange(newConfig);
  };

  return (
    <select
      value={value.protocol}
      onChange={handleChange}
      className="liquid-glass-input liquid-glass-select"
      style={{ width: "100%" }}
    >
      {PROTOCOL_TYPES.map((pt) => (
        <option key={pt} value={pt}>
          {t(PROTOCOL_REGISTRY[pt].i18nKey)}
        </option>
      ))}
    </select>
  );
}

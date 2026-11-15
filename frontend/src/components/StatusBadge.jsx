const LABELS = {
  uploading: "Uploading",
  processing: "Processing",
  ready: "Ready",
  failed: "Failed",
};

export default function StatusBadge({ status, progress }) {
  const label = LABELS[status] || status;
  const showPct = status === "processing" && typeof progress === "number";
  return (
    <span className={"badge " + status}>
      {label}
      {showPct ? ` ${progress}%` : ""}
    </span>
  );
}

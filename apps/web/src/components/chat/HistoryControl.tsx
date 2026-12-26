import { useGT } from "gt-react";

export function HistoryControl(props: {
  readonly onClick: (() => void) | undefined;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly label?: string;
}) {
  const gt = useGT();
  if (!props.onClick && !props.loading && !props.error) return null;
  const label = props.loading
    ? gt("Loading earlier messages…")
    : props.error
      ? gt("Retry loading earlier messages")
      : (props.label ?? gt("Load earlier messages"));
  return (
    <div className="pb-2 text-center text-xs text-muted-foreground">
      {props.onClick || props.loading ? (
        <button
          type="button"
          disabled={props.loading}
          aria-busy={props.loading}
          onClick={props.onClick}
          className="cursor-pointer rounded-sm px-2 py-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default disabled:hover:text-muted-foreground"
        >
          {label}
        </button>
      ) : null}
      {props.error && !props.loading ? <p role="status">{props.error}</p> : null}
    </div>
  );
}

// The production Club app icon used in GitHub / source-control sign-in surfaces.
import appIconUrl from "../../../../assets/club/apple-touch-icon.png";

export function T3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}

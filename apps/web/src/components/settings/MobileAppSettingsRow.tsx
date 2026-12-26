import { msg, useGT, useMessages } from "gt-react";
import { clubIOSDownloadUrl, isElectron } from "../../env";
import { AppleIcon } from "../Icons";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { QRCodeSvg } from "../ui/qr-code";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const availableStores = clubIOSDownloadUrl
    ? [{ label: msg("Download"), store: "Club iOS", url: clubIOSDownloadUrl, Icon: AppleIcon }]
    : [];
  if (availableStores.length === 0) return null;

  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      control={
        <div className="flex items-center gap-2">
          {availableStores.map(({ label, store, url, Icon }) => (
            <Popover key={store}>
              <PopoverTrigger render={<Button size="sm" variant="outline" />}>
                <Icon />
                {m(label)}
              </PopoverTrigger>
              <PopoverPopup align="end">
                <div className="flex flex-col items-center gap-3">
                  <PopoverTitle>{store}</PopoverTitle>
                  <p className="text-xs text-muted-foreground">
                    {isElectron
                      ? gt("Scan with your iPhone to download.")
                      : gt("Scan with your phone camera.")}
                  </p>
                  <div className="rounded-lg bg-white p-1.5">
                    <QRCodeSvg
                      value={url}
                      size={128}
                      level="M"
                      marginSize={1}
                      title={gt("{store} link", { store })}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    render={<a href={url} target="_blank" rel="noreferrer noopener" />}
                  >
                    {isElectron ? gt("Open download link") : gt("Open {store}", { store })}
                  </Button>
                </div>
              </PopoverPopup>
            </Popover>
          ))}
        </div>
      }
    />
  );
}

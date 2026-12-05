import { useState, type FormEvent } from "react";
import { Button, Input, useConfirm } from "../../kit";
import { api, useAuth } from "../../lib";
import { t, tx } from "../../i18n";
import { Section, useAction } from "../../ui/base";
import { Username } from "../../ui/username";
import type { ScrobblesCleared } from "../../../shared/account";
import { CleanupSettings } from "./cleanup";
import { ConfirmField } from "./shared";

function ScrobbleExport() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [artist, setArtist] = useState("");
  const invalidDate = [from, to].some((date) => date.length > 10);
  const invalidRange = Boolean(from && to && from > to);
  const disabled = invalidDate || invalidRange;
  const href = (format: "csv" | "json") => {
    if (disabled) return undefined;
    const query = new URLSearchParams({ format });
    if (from) query.set("from", from);
    if (to) query.set("to", to);
    if (artist.trim()) query.set("artist", artist.trim());
    return `/api/me/export?${query}`;
  };

  return (
    <div className="form">
      <p>{t("settings.exportScrobbleFiltersHint")}</p>
      <div className="pair">
        <label>
          {t("settings.exportFrom")}
          <Input type="date" max="9999-12-31" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          {t("settings.exportTo")}
          <Input type="date" max="9999-12-31" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <label>
        {t("settings.exportArtist")}
        <Input
          aria-label={t("settings.exportArtist")}
          value={artist}
          maxLength={255}
          onChange={(e) => setArtist(e.target.value)}
        />
      </label>
      {disabled && (
        <p className="form-error" role="alert">
          {t(invalidDate ? "settings.exportInvalidDate" : "settings.exportInvalidDateRange")}
        </p>
      )}
      <div className="row">
        <Button kind="btn" href={href("csv")} disabled={disabled} download>
          {t("settings.downloadCsv")}
        </Button>
        <Button kind="btn ghost" href={href("json")} disabled={disabled} download>
          {t("settings.downloadJson")}
        </Button>
      </div>
    </div>
  );
}

export function DataSettings() {
  const { me } = useAuth();
  const [pw, setPw] = useState("");
  const act = useAction();
  const c = useConfirm();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    c.ask({
      title: me?.impersonating
        ? t("settings.clearConfirmTitleAs", { name: me.username })
        : t("settings.clearConfirmTitle"),
      body: me?.impersonating
        ? t("settings.clearConfirmBodyAs", { name: me.username })
        : t("settings.clearConfirmBody"),
      action: t("settings.deleteAllScrobbles"),
      danger: true,
      run: () =>
        act.run(async () => {
          const r = await api<ScrobblesCleared>("/me/clear-scrobbles", { body: { password: pw } });
          setPw("");
          return t("settings.scrobblesDeleted", { count: r.deleted });
        }),
    });
  };

  return (
    <>
      {c.dialog}
      <Section title={t("settings.importHistory")}>
        <p>{t("settings.importHint")}</p>
        <Button kind="btn" href="/import">
          {t("settings.importHistory")}
        </Button>
      </Section>
      <Section title={t("settings.exportScrobbles")}>
        <ScrobbleExport />
      </Section>
      <Section title={t("settings.exportLoved")}>
        <p>{t("settings.exportLovedHint")}</p>
        <div className="row">
          <Button kind="btn" href="/api/me/export?format=csv&what=loved" download>
            {t("settings.downloadCsv")}
          </Button>
          <Button kind="btn ghost" href="/api/me/export?format=json&what=loved" download>
            {t("settings.downloadJson")}
          </Button>
        </div>
      </Section>
      {me && !me.impersonating && (
        <Section title={t("settings.exportAccountArchive")}>
          <p>{t("settings.exportAccountArchiveHint")}</p>
          <Button kind="btn" href="/api/me/archive" download>
            {t("settings.downloadJson")}
          </Button>
        </Section>
      )}
      {me && !me.impersonating && <CleanupSettings />}
      <Section title={t("settings.clearHistory")}>
        <form className="form" onSubmit={submit}>
          <p>{me?.impersonating ? t("settings.clearHintAs", { name: me.username }) : t("settings.clearHint")}</p>
          {me?.impersonating ? (
            <p className="muted small">{tx("settings.clearImpersonating", { name: <Username user={me} /> })}</p>
          ) : (
            <ConfirmField value={pw} onChange={setPw} />
          )}
          {act.note}
          <Button kind="btn danger" loading={act.busy} disabled={!me?.impersonating && !me?.hasPassword}>
            {t("settings.deleteAllScrobbles")}
          </Button>
        </form>
      </Section>
    </>
  );
}

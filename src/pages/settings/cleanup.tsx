import { useState } from "react";
import { Button, Input, useConfirm } from "../../kit";
import { api, dateTime, invalidateAll } from "../../lib";
import { t } from "../../i18n";
import { Section, useAction } from "../../ui/base";
import type { CleanupKind, CleanupPreview, ScrobblesDeleted } from "../../../shared/listening";

const COPY = {
  duplicates: {
    title: "settings.cleanupDuplicates",
    hint: "settings.cleanupDuplicatesHint",
    check: "settings.cleanupCheckDuplicates",
    confirmTitle: "settings.cleanupDuplicateTitle",
    confirmBody: "settings.cleanupDuplicateBody",
  },
  short: {
    title: "settings.cleanupShort",
    hint: "settings.cleanupShortHint",
    check: "settings.cleanupCheckShort",
    confirmTitle: "settings.cleanupShortTitle",
    confirmBody: "settings.cleanupShortBody",
  },
  range: {
    title: "settings.cleanupRange",
    hint: "settings.cleanupRangeHint",
    check: "settings.cleanupCheckRange",
    confirmTitle: "settings.cleanupRangeTitle",
    confirmBody: "settings.cleanupRangeBody",
  },
} as const;

function CleanupTool({ kind }: { kind: CleanupKind }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const check = useAction();
  const remove = useAction();
  const c = useConfirm();
  const copy = COPY[kind];
  const usesRange = kind === "range";
  const missing = usesRange && (!from || !to);
  const reversed = usesRange && Boolean(from && to && from > to);
  const range = usesRange && !missing ? { from, to } : undefined;

  const find = () =>
    check.run(async () => {
      setPreview(null);
      const query = new URLSearchParams({ kind });
      if (range) {
        query.set("from", range.from);
        query.set("to", range.to);
      }
      setPreview(await api<CleanupPreview>(`/me/cleanup?${query}`));
    });

  const removePreview = () => {
    if (!preview?.count) return;
    c.ask({
      title: t(copy.confirmTitle),
      body: usesRange ? t(copy.confirmBody, { from, to }) : t(copy.confirmBody),
      action: t("settings.cleanupRemove", { count: preview.count }),
      danger: true,
      run: () =>
        remove.run(async () => {
          const result = await api<ScrobblesDeleted>("/me/cleanup", {
            body: { kind, ...(range ? { from: range.from, to: range.to } : {}) },
          });
          setPreview(null);
          invalidateAll();
          return t("settings.scrobblesDeleted", { count: result.deleted });
        }),
    });
  };

  const changeDate = (set: (value: string) => void) => (value: string) => {
    set(value);
    setPreview(null);
  };

  return (
    <div className="cleanup-tool">
      <b>{t(copy.title)}</b>
      <p className="muted small">{t(copy.hint)}</p>
      {usesRange && (
        <div className="form">
          <div className="pair">
            <label>
              {t("settings.exportFrom")}
              <Input type="date" max="9999-12-31" value={from} onChange={(e) => changeDate(setFrom)(e.target.value)} />
            </label>
            <label>
              {t("settings.exportTo")}
              <Input type="date" max="9999-12-31" value={to} onChange={(e) => changeDate(setTo)(e.target.value)} />
            </label>
          </div>
        </div>
      )}
      {reversed && (
        <p className="form-error" role="alert">
          {t("settings.exportInvalidDateRange")}
        </p>
      )}
      <div className="row">
        <Button kind="btn ghost small" type="button" loading={check.busy} disabled={missing || reversed} onClick={find}>
          {t(copy.check)}
        </Button>
      </div>
      {check.note}
      {preview && preview.count > 0 && (
        <div className="cleanup-result">
          <p>{t("settings.cleanupFound", { count: preview.count })}</p>
          {preview.examples.length > 0 && (
            <ul className="cleanup-examples">
              {preview.examples.map((example) => (
                <li key={example.id}>
                  <span>
                    <b>{example.track}</b> · {example.artist}
                  </span>
                  <span className="muted small">{dateTime(example.playedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          <Button kind="btn danger small" type="button" loading={remove.busy} onClick={removePreview}>
            {t("settings.cleanupRemove", { count: preview.count })}
          </Button>
        </div>
      )}
      {preview && preview.count === 0 && <p className="muted">{t("settings.cleanupEmpty")}</p>}
      {remove.note}
      {c.dialog}
    </div>
  );
}

export function CleanupSettings() {
  return (
    <Section title={t("settings.cleanup")}>
      <p>{t("settings.cleanupHint")}</p>
      <div className="cleanup-tools">
        <CleanupTool kind="duplicates" />
        <CleanupTool kind="short" />
        <CleanupTool kind="range" />
      </div>
    </Section>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { previewRedactedUpstream, type UpstreamDef, type UpstreamDetail } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { serializeUpstreamToJson } from '@/lib/upstream-json';

export interface RedactedUpstreamPreviewState {
  // Upstream definition available for redacted display
  definition: UpstreamDef | null;
  // Formatted redacted JSON display string
  jsonText: string;
  // Whether draft differs from original config
  changed: boolean;
  // Whether backend redaction preview request is in flight
  loading: boolean;
  // Error message from redaction preview request
  error: string | null;
}

const REDACT_PREVIEW_DEBOUNCE_MS = 150;

/** Provide redacted preview for upstream drawer: use detail copy when clean, debounce backend preview when dirty */
export function useRedactedUpstreamPreview(params: {
  open: boolean;
  isEdit: boolean;
  detail: UpstreamDetail | null;
  draft: UpstreamDef;
  forceDraft: boolean;
  showSecrets: boolean;
  hasBlockingError: boolean;
}): RedactedUpstreamPreviewState {
  const { open, isEdit, detail, draft, forceDraft, showSecrets, hasBlockingError } = params;
  const { t } = useI18n();
  const [draftRedacted, setDraftRedacted] = useState<UpstreamDef | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const originalCanonical = useMemo(
    () => (detail ? serializeUpstreamToJson(detail.name, detail.definition) : ''),
    [detail],
  );
  const draftCanonical = useMemo(
    () => (detail ? serializeUpstreamToJson(detail.name, draft) : ''),
    [detail, draft],
  );
  const draftKey = useMemo(() => JSON.stringify(draft), [draft]);
  const changed = Boolean(isEdit && detail && (forceDraft || draftCanonical !== originalCanonical));
  const shouldFetch = Boolean(
    open && isEdit && detail && !showSecrets && changed && !hasBlockingError,
  );

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    if (!shouldFetch) {
      setLoading(false);
      setError(null);
      setDraftRedacted(null);
      return;
    }

    setLoading(true);
    setError(null);
    const snapshotDraft = JSON.parse(draftKey) as UpstreamDef;
    const timer = window.setTimeout(() => {
      void previewRedactedUpstream(snapshotDraft)
        .then((res) => {
          if (seq !== reqSeqRef.current) return;
          setDraftRedacted(res.redactedDefinition);
          setError(null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (seq !== reqSeqRef.current) return;
          setDraftRedacted(null);
          setError(getErrorMessage(err, translate('upstreamsForm.json.redactPreviewFailed')));
          setLoading(false);
        });
    }, REDACT_PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [shouldFetch, draftKey]);

  const definition =
    !isEdit || !detail ? null : changed ? draftRedacted : detail.redactedDefinition;
  const jsonText = useMemo(() => {
    if (!isEdit || !detail) return '';
    if (!changed) return serializeUpstreamToJson(detail.name, detail.redactedDefinition);
    if (error) return error;
    if (loading || !definition) return t('upstreamsForm.json.redactPreviewLoading');
    return serializeUpstreamToJson(detail.name, definition);
  }, [isEdit, detail, changed, error, loading, definition, t]);

  return {
    definition,
    jsonText,
    changed: Boolean(isEdit && detail && changed),
    loading: Boolean(isEdit && detail && changed && loading),
    error: isEdit && detail && changed ? error : null,
  };
}

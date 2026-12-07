import { useEffect, useMemo, useRef, useState } from 'react';
import { previewRedactedUpstream, type UpstreamDef, type UpstreamDetail } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { serializeUpstreamToJson } from '@/lib/upstream-json';

export interface RedactedUpstreamPreviewState {
  // 当前可用于脱敏展示的上游定义
  definition: UpstreamDef | null;
  // 格式化后的脱敏 JSON 展示文本
  jsonText: string;
  // 草稿是否相对原始配置发生变更
  changed: boolean;
  // 后端脱敏预览是否正在请求
  loading: boolean;
  // 脱敏预览请求错误信息
  error: string | null;
}

const REDACT_PREVIEW_DEBOUNCE_MS = 150;

/** 为上游配置抽屉提供脱敏预览，未改动直读详情脱敏副本，改动后防抖请求后端 */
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
          setError(getErrorMessage(err, '生成脱敏预览失败'));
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
    if (loading || !definition) return '正在生成脱敏预览…';
    return serializeUpstreamToJson(detail.name, definition);
  }, [isEdit, detail, changed, error, loading, definition]);

  return {
    definition,
    jsonText,
    changed: Boolean(isEdit && detail && changed),
    loading: Boolean(isEdit && detail && changed && loading),
    error: isEdit && detail && changed ? error : null,
  };
}

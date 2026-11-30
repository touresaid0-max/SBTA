import { useCallback, useRef } from 'react';

/**
 * Only the answer to the last request is shown (30/11/2026).
 *
 * A screen with a period sends a request at each change (on opening, then each date chosen or typed:
 * typing « 28 » goes through the 02 first). A longer period answers later, and its answer replaced
 * the one of the dates chosen: « 28/11 → 28/11 » showed the 27, the 29, or the whole month.
 *
 *   const beginRequest = useLatestRequest();
 *   const load = useCallback(async () => {
 *     const isCurrent = beginRequest();
 *     const { data } = await supabase.rpc(...);
 *     if (!isCurrent()) return;      // a newer request was sent meanwhile: this answer is dropped
 *     setRows(data);
 *   }, [dateFrom, dateTo, beginRequest]);
 */
export function useLatestRequest(): () => () => boolean {
  const last = useRef(0);
  return useCallback(() => {
    const id = ++last.current;
    return () => id === last.current;
  }, []);
}

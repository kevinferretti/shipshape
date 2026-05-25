import { useRef, useCallback, useEffect } from 'react';

interface UseAutoSaveOptions {
  onSave: (value: string) => Promise<void>;
  throttleMs?: number; // Default 500ms
  maxRetries?: number; // Default 3
  onStatusChange?: (status: AutoSaveStatus) => void;
  onError?: (error: unknown) => void;
}

export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export function useAutoSave({
  onSave,
  throttleMs = 500,
  maxRetries = 3,
  onStatusChange,
  onError,
}: UseAutoSaveOptions) {
  const lastSaveTimeRef = useRef(0);
  const pendingValueRef = useRef<string | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveSequenceRef = useRef(0);
  const isSavingRef = useRef(false);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, []);

  const save = useCallback(async (value: string, sequence: number, retryCount = 0) => {
    // Ignore if a newer save was initiated
    if (sequence < saveSequenceRef.current) return;

    isSavingRef.current = true;
    onStatusChange?.('saving');
    try {
      await onSave(value);
      lastSaveTimeRef.current = Date.now();

      // If value changed during save, trigger another save
      if (pendingValueRef.current !== null && pendingValueRef.current !== value) {
        const pending = pendingValueRef.current;
        pendingValueRef.current = null;
        saveSequenceRef.current++;
        await save(pending, saveSequenceRef.current);
        return;
      }
      onStatusChange?.('saved');
    } catch (err) {
      // Silent retry
      if (retryCount < maxRetries) {
        await new Promise(r => setTimeout(r, 1000 * (retryCount + 1)));
        await save(value, sequence, retryCount + 1);
      } else {
        console.error('Auto-save failed after retries:', err);
        onStatusChange?.('error');
        onError?.(err);
      }
    } finally {
      isSavingRef.current = false;
    }
  }, [onSave, maxRetries, onStatusChange, onError]);

  const throttledSave = useCallback((value: string) => {
    const now = Date.now();
    const timeSinceLastSave = now - lastSaveTimeRef.current;

    // Clear any pending trailing save
    if (timeoutRef.current) clearTimeout(timeoutRef.current);

    // If currently saving, queue this value
    if (isSavingRef.current) {
      pendingValueRef.current = value;
      return;
    }

    // Throttle: if enough time has passed, save immediately
    if (timeSinceLastSave >= throttleMs) {
      saveSequenceRef.current++;
      save(value, saveSequenceRef.current);
      return;
    }

    // Otherwise schedule a trailing save for the end of the throttle window
    timeoutRef.current = setTimeout(() => {
      saveSequenceRef.current++;
      save(value, saveSequenceRef.current);
    }, throttleMs);
  }, [save, throttleMs]);

  return throttledSave;
}

import {
  useCallback, useEffect, useMemo, useRef,
} from 'react';
import { useDispatch } from 'react-redux';
import { useCurrentComponent, useCurrentIdentifier } from '../routes/utils';
import { useStoreDispatch, useStoreActions } from '../store/store';
import { ParticipantData, WebsiteComponent } from '../parser/types';
import { PREFIX as BASE_PREFIX } from '../utils/Prefix';

const PREFIX = '@REVISIT_COMMS';

export function IframeController({ currentConfig, provState, answers }: { currentConfig: WebsiteComponent; provState?: unknown, answers: ParticipantData['answers'] }) {
  const {
    setReactiveAnswers, updateResponseBlockValidation,
  } = useStoreActions();
  const storeDispatch = useStoreDispatch();
  const dispatch = useDispatch();
  const identifier = useCurrentIdentifier();

  const ref = useRef<HTMLIFrameElement>(null);

  const iframeId = useMemo(
    () => (crypto.randomUUID ? crypto.randomUUID() : `testID-${Date.now()}`),
    [],
  );

  // Set once the page in the iframe has loaded, and once it has shown its content (the email)
  const isLoaded = useRef(false);
  const hasContent = useRef(false);
  const needsContent = Object.keys(currentConfig.parameters ?? {}).length > 0;

  // Load the iframe again when its page did not arrive (connection lost): as soon as the browser is online again,
  // and after 20 seconds, then 40, 80, ... so that a slow connection gets the time it needs. Without this the
  // participant sees an empty frame and cannot go on.
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>;
    const isMissing = () => !isLoaded.current || (needsContent && !hasContent.current);
    const loadIfMissing = () => {
      if (isMissing() && ref.current && navigator.onLine) {
        ref.current.src = `${ref.current.src}`;
      }
    };
    const checkAfter = (delay: number) => {
      timeout = setTimeout(() => {
        if (isMissing()) {
          loadIfMissing();
          checkAfter(delay * 2);
        }
      }, delay);
    };
    checkAfter(20000);
    window.addEventListener('online', loadIfMissing);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener('online', loadIfMissing);
    };
  }, [needsContent]);

  // navigation
  const currentComponent = useCurrentComponent();

  const sendMessage = useCallback(
    (tag: string, message: unknown) => {
      ref.current?.contentWindow?.postMessage(
        {
          error: false,
          type: `${PREFIX}/${tag}`,
          iframeId,
          message,
        },
        '*',
      );
    },
    [ref, iframeId],
  );

  useEffect(() => {
    if (provState) {
      sendMessage('PROVENANCE', provState);
    }
  }, [provState, sendMessage]);

  useEffect(() => {
    if (answers) {
      sendMessage('ANSWERS', answers);
    }
  }, [answers, sendMessage]);

  useEffect(() => {
    const handler = (e: MessageEvent) => {
      const { data } = e;
      if (typeof data === 'object' && iframeId === data.iframeId) {
        switch (data.type) {
          case `${PREFIX}/WINDOW_READY`:
            isLoaded.current = true;
            if (currentConfig.parameters) {
              sendMessage('STUDY_DATA', currentConfig.parameters);
            }
            // The answers are first posted when the iframe mounts, often before its page can
            // listen; post them again once the page reports that it is ready.
            if (answers) {
              sendMessage('ANSWERS', answers);
            }
            break;
          case `${PREFIX}/READY`:
            break;
          case `${PREFIX}/ANSWERS`:
            // The email page reports "trialStart" once the email is shown
            hasContent.current ||= JSON.stringify(data.message ?? '').includes('"trialStart"');
            storeDispatch(setReactiveAnswers(data.message));
            storeDispatch(updateResponseBlockValidation({
              location: 'stimulus',
              identifier,
              status: true,
              values: data.message,
            }));
            break;
          case `${PREFIX}/PROVENANCE`:
            storeDispatch(updateResponseBlockValidation({
              location: 'stimulus',
              identifier,
              values: {},
              status: true,
              provenanceGraph: data.message,
            }));
            break;
          default:
            break;
        }
      }
    };

    window.addEventListener('message', handler);

    return () => window.removeEventListener('message', handler);
  }, [storeDispatch, dispatch, iframeId, currentConfig, sendMessage, setReactiveAnswers, updateResponseBlockValidation, identifier, answers]);

  return (
    <iframe
      ref={ref}
      style={{ width: '100%', flexGrow: 1, border: 0 }}
      src={
        currentConfig.path.startsWith('http')
          ? currentConfig.path
          : `${BASE_PREFIX}${currentConfig.path}?trialid=${currentComponent}&id=${iframeId}`
      }
    />
  );
}

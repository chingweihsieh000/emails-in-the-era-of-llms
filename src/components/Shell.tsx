import {
  ReactNode,
  useEffect,
  useState,
  useMemo,
} from 'react';
import { Provider } from 'react-redux';
import { RouteObject, useRoutes, useSearchParams } from 'react-router';
import {
  Button, Center, LoadingOverlay, Stack, Text, Title,
} from '@mantine/core';
import {
  GlobalConfig,
  Nullable,
  ParsedConfig,
  StudyConfig,
} from '../parser/types';
import { useStudyId } from '../routes/utils';
import {
  StudyStoreContext,
  StudyStore,
  studyStoreCreator,
} from '../store/store';

import { ComponentController } from '../controllers/ComponentController';
import { NavigateWithParams } from '../utils/NavigateWithParams';
import { StepRenderer } from './StepRenderer';
import { useStorageEngine } from '../storage/storageEngineHooks';
import { generateSequenceArray } from '../utils/handleRandomSequences';
import { getStudyConfig } from '../utils/fetchConfig';
import { ParticipantMetadata } from '../store/types';
import { ErrorLoadingConfig } from './ErrorLoadingConfig';
import { ResourceNotFound } from '../ResourceNotFound';
import { encryptIndex } from '../utils/encryptDecryptIndex';
import { parseStudyConfig } from '../parser/parser';
import { hash } from '../storage/engines/utils';

// Starting a session takes several calls to the server; one of them can fail on a bad connection
const START_ATTEMPTS = 4;

export function Shell({ globalConfig }: { globalConfig: GlobalConfig }) {
  // Pull study config
  const studyId = useStudyId();
  const [activeConfig, setActiveConfig] = useState<ParsedConfig<StudyConfig> | null>(null);
  const isValidStudyId = globalConfig.configsList.includes(studyId) || studyId === '__revisit-widget';

  useEffect(() => {
    if (studyId !== '__revisit-widget') {
      getStudyConfig(studyId, globalConfig).then((config) => {
        setActiveConfig(config);
      });
      return () => {};
    }
    if (globalConfig && studyId) {
      const messageListener = (event: MessageEvent) => {
        if (event.data.type === 'revisitWidget/CONFIG') {
          parseStudyConfig(event.data.payload).then(async (config) => {
            setActiveConfig(config);
            const sequenceArray = await generateSequenceArray(config);
            window.parent.postMessage({ type: 'revisitWidget/SEQUENCE_ARRAY', payload: sequenceArray }, '*');
          });
        }
      };

      window.addEventListener('message', messageListener);

      window.parent.postMessage({ type: 'revisitWidget/READY' }, '*');

      return () => {
        window.removeEventListener('message', messageListener);
      };
    }
    return () => {};
  }, [globalConfig, studyId]);

  const [routes, setRoutes] = useState<RouteObject[]>([]);
  const [store, setStore] = useState<Nullable<StudyStore>>(null);
  const [startFailed, setStartFailed] = useState(false);
  const { storageEngine } = useStorageEngine();
  const [searchParams] = useSearchParams();

  const participantId = useMemo(() => searchParams.get('participantId'), [searchParams]);

  useEffect(() => {
    let cancelled = false;

    async function initializeUserStoreRouting(attempt: number = 1) {
      // Check that we have a storage engine and active config (studyId is set for config, but typescript complains)
      if (!storageEngine || !activeConfig || !studyId) return;

      try {
      // Make sure that we have a study database and that the study database has a sequence array
        await storageEngine.initializeStudyDb(studyId);
        await storageEngine.saveConfig(activeConfig);

        const configHash = await hash(JSON.stringify(activeConfig));
        const sequenceArray = await storageEngine.getSequenceArray(configHash);
        if (!sequenceArray) {
          await storageEngine.setSequenceArray(
            await generateSequenceArray(activeConfig),
            configHash,
          );
        }

        // Get or generate participant session
        const urlParticipantId = activeConfig.uiConfig.urlParticipantIdParam
          ? searchParams.get(activeConfig.uiConfig.urlParticipantIdParam)
          || undefined
          : undefined;
        const searchParamsObject = Object.fromEntries(searchParams.entries());

        const ip: { ip: string } = { ip: '' };

        const metadata: ParticipantMetadata = {
          language: navigator.language,
          userAgent: navigator.userAgent,
          resolution: {
            width: window.screen.width,
            height: window.screen.height,
            availHeight: window.screen.availHeight,
            availWidth: window.screen.availWidth,
            colorDepth: window.screen.colorDepth,
            orientation: window.screen.orientation?.type ?? '', // not available in older browsers
            pixelDepth: window.screen.pixelDepth,
          },
          ip: ip.ip,
        };

        const [participantSession, modes] = await Promise.all([
          storageEngine.initializeParticipantSession(
            searchParamsObject,
            activeConfig,
            metadata,
            participantId || urlParticipantId,
          ),
          storageEngine.getModes(studyId),
        ]);
        const activeHash = await hash(JSON.stringify(activeConfig));

        let participantConfig = activeConfig;

        if (participantSession.participantConfigHash !== activeHash) {
          const ownConfig = (await storageEngine.getAllConfigsFromHash([participantSession.participantConfigHash], studyId))[participantSession.participantConfigHash] as ParsedConfig<StudyConfig>;
          // Not stored (its upload failed): the present version is better than a survey that does not open
          if (ownConfig?.components) participantConfig = ownConfig;
        }

        // Initialize the redux stores
        const newStore = await studyStoreCreator(
          studyId,
          participantConfig,
          participantSession.sequence,
          metadata,
          participantSession.answers,
          modes,
          participantSession.participantId,
          participantSession.completed,
          false,
        );
        setStore(newStore);
      } catch (error) {
        console.error('Error initializing user store routing:', error);
        // With a cloud storage, never open the survey without saving: try again, then say that it could not be loaded
        if (storageEngine.getEngine() !== 'localStorage') {
          if (cancelled) return;
          if (attempt < START_ATTEMPTS) {
            await new Promise((resolve) => { setTimeout(resolve, attempt * 2000); });
            if (!cancelled) await initializeUserStoreRouting(attempt + 1);
            return;
          }
          setStartFailed(true);
          return;
        }
        // Fallback: initialize the store with empty data
        const emptyStore = await studyStoreCreator(
          studyId,
          activeConfig,
          generateSequenceArray(activeConfig)[0],
          {
            language: '',
            userAgent: '',
            resolution: {
              width: 0,
              height: 0,
              availHeight: 0,
              availWidth: 0,
              colorDepth: 0,
              orientation: '',
              pixelDepth: 0,
            },
            ip: '',
          },
          {},
          { studyNavigatorEnabled: true, analyticsInterfacePubliclyAccessible: true, dataCollectionEnabled: false },
          '',
          false,
          true,
        );
        setStore(emptyStore);
      }

      // Initialize the routing
      setRoutes([
        {
          element: <StepRenderer />,
          children: [
            {
              path: '/',
              element: <NavigateWithParams to={encryptIndex(0)} replace />,
            },
            {
              path: '/:index/:funcIndex?',
              element:
                activeConfig.errors.length > 0 ? (
                  <>
                    <Title order={2} mb={8}>
                      Error loading config
                    </Title>
                    <ErrorLoadingConfig
                      issues={activeConfig.errors}
                      type="error"
                    />
                  </>
                ) : (
                  <ComponentController />
                ),
            },
          ],
        },
      ]);
    }
    initializeUserStoreRouting();

    return () => { cancelled = true; };
  }, [storageEngine, activeConfig, studyId, searchParams, participantId]);

  const routing = useRoutes(routes);

  let toRender: ReactNode = null;

  // Definitely a 404
  if (!isValidStudyId) {
    toRender = <ResourceNotFound />;
  } else if (startFailed) {
    toRender = (
      <Center h="100vh" p="lg">
        <Stack align="center" maw={420}>
          <Title order={3}>The survey could not be loaded</Title>
          <Text ta="center">
            Please check your internet connection and reload the page. Answers you have already sent are saved.
          </Text>
          <Button onClick={() => window.location.reload()}>Reload the page</Button>
        </Stack>
      </Center>
    );
  } else if (routes.length === 0) {
    toRender = <LoadingOverlay visible />;
  } else {
    // If routing is null, we didn't match any routes
    toRender = routing && store ? (
      <StudyStoreContext.Provider value={store}>
        <Provider store={store.store}>{routing}</Provider>
      </StudyStoreContext.Provider>
    ) : (
      <ResourceNotFound />
    );
  }
  return toRender;
}

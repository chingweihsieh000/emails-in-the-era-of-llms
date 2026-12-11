import {
  lazy, Suspense, useEffect, useState,
} from 'react';
import { BrowserRouter, Route, Routes } from 'react-router';
import { ModalsProvider } from '@mantine/modals';
import { AppShell, LoadingOverlay } from '@mantine/core';
import { ConfigSwitcher } from './components/ConfigSwitcher';
import { Shell } from './components/Shell';
import { parseGlobalConfig } from './parser/parser';
import {
  GlobalConfig, Nullable, ParsedConfig, StudyConfig,
} from './parser/types';
import { PREFIX } from './utils/Prefix';
import { ProtectedRoute } from './ProtectedRoute';
import { Login } from './Login';
import { AuthProvider } from './store/hooks/useAuth';
import { NavigateWithParams } from './utils/NavigateWithParams';
import { AppHeader } from './analysis/interface/AppHeader';
import { fetchStudyConfigs } from './utils/fetchConfig';
import { initializeStorageEngine } from './storage/initialize';
import { useStorageEngine } from './storage/storageEngineHooks';
import { PageTitle } from './utils/PageTitle';
import { isCloudStorageEngine } from './storage/engines/utils';

// The admin pages are downloaded only when they are opened, so participants do not wait for them
const GlobalSettings = lazy(() => import('./components/settings/GlobalSettings').then((m) => ({ default: m.GlobalSettings })));
const StudyAnalysisTabs = lazy(() => import('./analysis/individualStudy/StudyAnalysisTabs').then((m) => ({ default: m.StudyAnalysisTabs })));

async function fetchGlobalConfigArray() {
  const globalFile = await fetch(`${PREFIX}global.json`);
  const configs = await globalFile.text();
  return parseGlobalConfig(configs);
}

export function GlobalConfigParser() {
  const [globalConfig, setGlobalConfig] = useState<Nullable<GlobalConfig>>(null);
  const [studyConfigs, setStudyConfigs] = useState<Record<string, ParsedConfig<StudyConfig> | null>>({});

  useEffect(() => {
    async function fetchData() {
      if (globalConfig) {
        setStudyConfigs(await fetchStudyConfigs(globalConfig));
      }
    }
    fetchData();
  }, [globalConfig]);

  useEffect(() => {
    if (globalConfig) return;

    fetchGlobalConfigArray().then((gc) => {
      setGlobalConfig(gc);
    });
  }, [globalConfig]);

  // Initialize storage engine
  const { storageEngine, setStorageEngine } = useStorageEngine();
  useEffect(() => {
    if (storageEngine !== undefined) return;

    async function fn() {
      const _storageEngine = await initializeStorageEngine();
      setStorageEngine(_storageEngine);
    }
    fn();
  }, [setStorageEngine, storageEngine]);

  const analysisProtectedCallback = async (studyId:string) => {
    if (storageEngine && isCloudStorageEngine(storageEngine)) {
      const modes = await storageEngine.getModes(studyId);
      if (modes.analyticsInterfacePubliclyAccessible) {
        // If accessible, disable
        return false;
      }
      // If not accessible, enable protection
      return true;
    }
    return false;
  };

  return globalConfig ? (
    <BrowserRouter basename={PREFIX}>
      <AuthProvider>
        <ModalsProvider>
          <Routes>
            <Route
              path="/"
              element={(
                <>
                  <PageTitle title="ReVISit | Home" />
                  <AppShell
                    padding="md"
                    header={{ height: 70 }}
                  >
                    <AppHeader studyIds={globalConfig.configsList} />
                    <ConfigSwitcher
                      globalConfig={globalConfig}
                      studyConfigs={studyConfigs}
                    />
                  </AppShell>
                </>
            )}
            />
            <Route
              path="/:studyId/*"
              element={(
                <>
                  <PageTitle title="ReVISit | Study" />
                  <Shell globalConfig={globalConfig} />
                </>
                )}
            />
            <Route
              path="/analysis/stats/:studyId/:analysisTab/:trialId?"
              element={(
                <>
                  <PageTitle title="ReVISit | Analysis" />
                  <ProtectedRoute paramToCheck="studyId" paramCallback={analysisProtectedCallback}>
                    <AppShell
                      padding="md"
                      header={{ height: 70 }}
                    >
                      <Suspense fallback={<LoadingOverlay visible />}>
                        <StudyAnalysisTabs
                          globalConfig={globalConfig}
                        />
                      </Suspense>
                    </AppShell>
                  </ProtectedRoute>
                </>
            )}
            />
            <Route
              path="/analysis/stats/:studyId"
              element={<NavigateWithParams to="./summary" replace />}
            />
            <Route
              path="/settings"
              element={(
                <ProtectedRoute>
                  <PageTitle title="ReVISit | Settings" />
                  <AppShell
                    padding="md"
                    header={{ height: 70 }}
                  >
                    <AppHeader studyIds={globalConfig.configsList} />
                    <AppShell.Main>
                      <Suspense fallback={<LoadingOverlay visible />}><GlobalSettings /></Suspense>
                    </AppShell.Main>
                  </AppShell>
                </ProtectedRoute>
            )}
            />
            <Route
              path="/login"
              element={(
                <>
                  <PageTitle title="ReVISit | Login" />
                  <AppShell
                    padding="md"
                    header={{ height: 70 }}
                  >
                    <AppHeader studyIds={globalConfig.configsList} />

                    <AppShell.Main>
                      <Login />
                    </AppShell.Main>
                  </AppShell>
                </>
            )}
            />
          </Routes>
        </ModalsProvider>
      </AuthProvider>
    </BrowserRouter>
  ) : null;
}

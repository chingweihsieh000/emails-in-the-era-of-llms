import { sanitizeStringForUrl } from './sanitizeStringForUrl';
import { GlobalConfig, ParsedConfig, StudyConfig } from '../parser/types';
import { parseStudyConfig } from '../parser/parser';
import { PREFIX } from './Prefix';

// Downloads a file of the survey, and tries again when the connection fails
export async function fetchText(url: string, attempt: number = 1): Promise<string> {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    return await response.text();
  } catch (error) {
    if (attempt >= 8) throw error;
    await new Promise((resolve) => { setTimeout(resolve, Math.min(attempt, 4) * 1000); });
    return fetchText(url, attempt + 1);
  }
}

async function fetchStudyConfig(configLocation: string) {
  const config = await fetchText(`${PREFIX}${configLocation}`);
  return await parseStudyConfig(config);
}

export async function getStudyConfig(studyId: string, globalConfig: GlobalConfig) {
  const configKey = globalConfig.configsList.find(
    (c) => sanitizeStringForUrl(c) === studyId,
  );
  if (configKey) {
    const configJSON = globalConfig.configs[configKey];
    return await fetchStudyConfig(`${configJSON.path}`);
  }
  return null;
}

export async function fetchStudyConfigs(globalConfig: GlobalConfig) {
  const studyConfigs: Record<string, ParsedConfig<StudyConfig> | null> = {};
  const configPromises = globalConfig.configsList
    .map(async (configId) => getStudyConfig(configId, globalConfig));

  const configs = await Promise.all(configPromises);

  globalConfig.configsList.forEach((configId, idx) => {
    studyConfigs[configId] = configs[idx];
  });

  return studyConfigs;
}

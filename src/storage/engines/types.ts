import localforage from 'localforage';
import { v4 as uuidv4 } from 'uuid';
import throttle from 'lodash.throttle';
import { StudyConfig } from '../../parser/types';
import { ParticipantMetadata, Sequence } from '../../store/types';
import { ParticipantData } from '../types';
import { hash, isParticipantData } from './utils';
import { RevisitNotification } from '../../utils/notifications';
import {
  ParticipantTags, Tag, TaglessEditedText, TranscribedAudio,
} from '../../analysis/individualStudy/thinkAloud/types';

export interface StoredUser {
  email: string | null,
  uid: string | null,
}

export interface UserWrapped {
  user: StoredUser | null,
  determiningStatus: boolean,
  isAdmin: boolean,
  adminVerification:boolean
}

export type SequenceAssignment = {
  participantId: string;
  timestamp: number; // Use Timestamp for Firebase, number for local storage
  rejected: boolean;
  claimed: boolean;
  owner?: string; // Firebase: the anonymous visitor this entry belongs to; only they (and the admin) may change it
  completed: number | null;
  createdTime: number;
  total: number; // Total number of questions/steps
  answered: string[]; // Number of answered questions
  isDynamic: boolean; // Whether the study contains dynamic blocks
  stage: string; // The stage of the participant in the study
};

export type REVISIT_MODE = 'dataCollectionEnabled' | 'studyNavigatorEnabled' | 'analyticsInterfacePubliclyAccessible';

export interface StageInfo {
  stageName: string;
  color: string;
}

interface StageData {
  currentStage: StageInfo;
  allStages: StageInfo[];
}

const defaultStageColor = '#F05A30';

export type StorageObjectType = 'sequenceArray' | 'participantData' | 'config' | string;
export type StorageObject<T extends StorageObjectType> =
  T extends 'sequenceArray'
    ? Sequence[]
    : T extends 'participantData'
    ? ParticipantData
    : T extends 'config'
    ? StudyConfig
    : T extends 'transcription.txt'
    ? TranscribedAudio
    : T extends 'editedText'
    ? TaglessEditedText[]
    : T extends 'participantTags'
    ? ParticipantTags
    : T extends 'tags'
    ? Tag[]
    : Blob; // Fallback for any random string

interface CloudStorageEngineError {
  title: string;
  message: string;
  details?: string;
}

// Success response always has list of notifications which are then presented to user. Notifications can contain pieces which are individual errors from upstream functions.
interface ActionResponseSuccess {
  status: 'SUCCESS';
  error?: undefined;
  notifications?: RevisitNotification[];
}

// Failed responses never take notifications, only report error. Notifications will be handled in downstream functions.
interface ActionResponseFailed {
  status: 'FAILED';
  error: CloudStorageEngineError;
  notifications?: undefined;
}

export type ActionResponse =
  | ActionResponseSuccess
  | ActionResponseFailed;

// Represents a snapshot name item with an original name and an optional alternate (renamed) name.
export type SnapshotDocContent = Record<string, { name: string; }>;

// Number of pages that have been answered (Next pressed)
const countAnswered = (answers: ParticipantData['answers']) => Object.values(answers).filter((answer) => answer.endTime > 0).length;

const INCOMPLETE_SNAPSHOT = 'The copy is not complete.';

export abstract class StorageEngine {
  protected engine: 'localStorage' | 'supabase' | 'firebase';

  protected testing: boolean;

  protected cloudEngine: boolean = false;

  protected connected = false;

  protected localForage = localforage.createInstance({
    name: 'revisit',
  });

  protected collectionPrefix = import.meta.env.DEV ? 'dev-' : 'prod-';

  // The sequence array as read when the page opened, so it is not downloaded twice
  private loadedSequenceArray: Sequence[] | null = null;

  // The server refused to give this participant's file: it was made under another sign-in
  protected ownFileRefused: boolean = false;

  private startedOverAfterRefusal: boolean = false;

  private numberChanges: number = 0;

  // Where the list of sequences of the loaded version is stored
  private sequenceArrayPrefix: string = '';

  private verifyingCompletion = false;

  // The upload of the participant data that is running, and whether newer data have to be uploaded after it
  private currentUpload: Promise<void> | null = null;

  private uploadAgain = false;

  // Since when the uploaded data of this participant cannot be read
  private unreadableSince: number | null = null;

  protected studyId: string | undefined;

  protected currentParticipantId: string | undefined;

  protected participantData: ParticipantData | undefined;

  // Ids of assets (eg. audio/screen recording) being uploaded.
  protected uploadingAssetIds: string[] = [];

  constructor(engine: typeof this.engine, testing: boolean) {
    this.engine = engine;
    this.testing = testing;
  }

  isConnected() {
    return this.connected;
  }

  getEngine() {
    return this.engine;
  }

  isCloudEngine() {
    return this.cloudEngine;
  }

  /*
  * PRIMITIVE METHODS
  * These methods are provided by the storage engine implementation and are used by the higher-level methods.
  */
  /* Storage ------------------------------------------------------------- */
  // Gets an object from the storage engine. The object is identified by its type and studyId.
  protected abstract _getFromStorage<T extends StorageObjectType>(prefix: string, type: T, studyId?: string): Promise<StorageObject<T> | null>;

  // Pushes an object to the storage engine. The object is identified by its type and studyId.
  protected abstract _pushToStorage<T extends StorageObjectType>(prefix: string, type: T, objectToUpload: StorageObject<T>): Promise<void>;

  // Deletes an object from the storage engine. The object is identified by its type and studyId.
  protected abstract _deleteFromStorage<T extends StorageObjectType>(prefix: string, type: T): Promise<void>;

  // Caches an object in the storage engine (using cache headers) to avoid fetching it from the server every time.
  protected abstract _cacheStorageObject<T extends StorageObjectType>(prefix: string, type: T): Promise<void>;

  /* Realtime database --------------------------------------------------- */
  // Verifies that the realtime study database and storage is set up correctly.
  protected abstract _verifyStudyDatabase(): Promise<void>;

  // Gets the current config hash from the storage engine using the engine's realtime database.
  protected abstract _getCurrentConfigHash(): Promise<string | null>;

  // Sets the current config hash in the storage engine using the engine's realtime database.
  protected abstract _setCurrentConfigHash(configHash: string): Promise<void>;

  /* General/Realtime ---------------------------------------------------- */
  // Gets all sequence assignments for the given studyId. The sequence assignments are sorted ascending by timestamp.
  public abstract getAllSequenceAssignments(studyId: string): Promise<SequenceAssignment[]>;

  // Creates a sequence assignment for the given participantId and sequenceAssignment. Cloud storage engines should use the realtime database to create the sequence assignment and should use the server to prevent race conditions (i.e. using server timestamps).
  protected abstract _createSequenceAssignment(participantId: string, sequenceAssignment: SequenceAssignment, withServerTimestamp: boolean): Promise<void>;

  // Sets the participant to completed in the sequence assignments in the realtime database.
  protected abstract _completeCurrentParticipantRealtime(): Promise<void>;

  // Rejects the participant in the realtime database sequence assignments. This must also reverse any claimed sequence assignments.
  protected abstract _rejectParticipantRealtime(participantId: string): Promise<void>;

  // Unrejects the participant in the realtime database sequence assignments. This must also reverse any claimed sequence assignments.
  protected abstract _undoRejectParticipantRealtime(participantId: string): Promise<void>;

  // Helper function to claim a sequence assignment of the given participant in the realtime database.
  protected abstract _claimSequenceAssignment(participantId: string, sequenceAssignment: SequenceAssignment): Promise<void>;

  // Sets up the study database (firestore, indexedDB, etc.) for the given studyId. Also sets the studyId in the storage engine.
  abstract initializeStudyDb(studyId: string): Promise<void>;

  // Connects to the storage engine. This method might not need to do anything for some storage engines, but it is required for consistency.
  // It should set the `connected` property to true if the connection is successful.
  abstract connect(): Promise<void>;

  // Gets the modes for the given studyId. The modes are stored as a record with the mode name as the key and a boolean value indicating whether the mode is enabled or not.
  abstract getModes(studyId: string): Promise<Record<REVISIT_MODE, boolean> & { stage?: StageData }>;

  // Sets the mode for the given studyId. The mode is stored as a record with the mode name as the key and a boolean value indicating whether the mode is enabled or not.
  abstract setMode(studyId: string, mode: REVISIT_MODE, value: boolean): Promise<void>;

  // Protected helper: Sets the full modes document (including stage data and mode flags)
  protected abstract _setModesDocument(studyId: string, modesDocument: Record<REVISIT_MODE, boolean> & { stage?: StageData }): Promise<void>;

  // Gets the audio URL for the given task and participantId. This method is used to fetch the audio file from the storage engine.
  protected abstract _getAudioUrl(task: string, participantId?: string): Promise<string | null>;

  // Gets the screen recording URL for the given task and participantId. This method is used to fetch the screen recording video file from the storage engine.
  protected abstract _getScreenRecordingUrl(task: string, participantId?: string): Promise<string | null>;

  // Gets the transcript URL for the given task and participantId. (Optional - not all storage engines need to implement this, only if they generate transcripts).
  protected _getTranscriptUrl?(task: string, participantId?: string): Promise<string | null>;

  // Resets the entire study database for testing purposes. This is used to reset the study database to a clean state for testing.
  protected abstract _testingReset(studyId: string): Promise<void>;

  /* Snapshots ----------------------------------------------------------- */
  // Gets the snapshot doc for the given studyId.
  abstract getSnapshots(studyId: string): Promise<SnapshotDocContent>;

  // Checks if the storage directory to see if the given path exists.
  protected abstract _directoryExists(path: string): Promise<boolean>;

  // Copies a storage directory and all its contents.
  protected abstract _copyDirectory(source: string, target: string): Promise<void>;

  // Deletes a storage directory and all its contents.
  protected abstract _deleteDirectory(path: string): Promise<void>;

  // Copies the realtime data from the source to the target. This is used by createSnapshot to copy the realtime data associated with a snapshot.
  protected abstract _copyRealtimeData(source: string, target: string): Promise<void>;

  // Deletes the realtime data for the given target. This is used by removeSnapshotOrLive to delete the realtime data associated with a snapshot or live data.
  protected abstract _deleteRealtimeData(path: string): Promise<void>;

  // Adds a directory name to the metadata. This is used by createSnapshot
  protected abstract _addDirectoryNameToSnapshots(directoryName: string, studyId: string): Promise<void>;

  // Removes a snapshot from the metadata. This is used by removeSnapshotOrLive
  protected abstract _removeDirectoryNameFromSnapshots(directoryName: string, studyId: string): Promise<void>;

  // Updates a snapshot in the metadata. This is used by renameSnapshot
  protected abstract _changeDirectoryNameInSnapshots(oldName: string, newName: string, studyId: string): Promise<void>;

  /*
  * THROTTLED METHODS
  * These methods are used to throttle the calls to the storage engine's methods that can be called frequently.
  */
  private __throttleVerifyStudyDatabase = throttle(
    () => new Promise<void>((resolve, reject) => {
      this._verifyStudyDatabase()
        .then(() => {
          resolve();
        })
        .catch((e) => {
          this.connected = false;
          console.error('Error verifying study database:', e);
          reject(e);
        });
    }),
    10000,
  );

  private __throttleSaveAnswers = throttle(async () => { await this._saveAnswers(); }, 3000);

  /*
  * HIGHER-LEVEL METHODS
  * These methods are used by the application to interact with the storage engine and provide consistent behavior across different storage engines.
  * They are built on top of the primitive methods and provide a more user-friendly interface.
  */
  // Verify study database using provided primitive from storage engine with a throttle of 10 seconds.
  protected async verifyStudyDatabase() {
    return await this.__throttleVerifyStudyDatabase();
  }

  async getStageData(studyId: string): Promise<StageData> {
    const modesDoc = await this.getModes(studyId);

    if (modesDoc && modesDoc.stage) {
      return modesDoc.stage as StageData;
    }

    // Set default stage data if it doesn't exist
    const defaultStageData: StageData = {
      currentStage: { stageName: 'DEFAULT', color: defaultStageColor },
      allStages: [{ stageName: 'DEFAULT', color: defaultStageColor }],
    };
    try {
      await this.setCurrentStage(studyId, 'DEFAULT', defaultStageColor);
    } catch {
      console.warn('The default stage could not be stored'); // only the admin may write the settings
    }
    return defaultStageData;
  }

  // Setting current stage
  async setCurrentStage(studyId: string, stageName: string, color: string = defaultStageColor): Promise<void> {
    const modesDoc = await this.getModes(studyId);

    // Initialize if doesn't exist or invalid
    if (!modesDoc.stage) {
      modesDoc.stage = {
        currentStage: { stageName: 'DEFAULT', color: defaultStageColor },
        allStages: [{ stageName: 'DEFAULT', color: defaultStageColor }],
      };
    }

    // Check if stage already exists in allStages
    const existingStageIndex = modesDoc.stage.allStages.findIndex(
      (s) => s.stageName === stageName,
    );

    if (existingStageIndex === -1) {
      modesDoc.stage.allStages.push({ stageName, color });
    }

    modesDoc.stage.currentStage = { stageName, color };

    const updatedModesDoc = {
      ...modesDoc,
      stage: modesDoc.stage,
    };

    await this._setModesDocument(studyId, updatedModesDoc);
  }

  // Updating stage color
  async updateStageColor(studyId: string, stageName: string, color: string): Promise<void> {
    const modesDoc = await this.getModes(studyId);

    if (!modesDoc.stage) {
      throw new Error('Stage data not initialized');
    }

    const updatedAllStages = modesDoc.stage.allStages.map(
      (s) => (s.stageName === stageName ? { ...s, color } : s),
    );

    const updatedCurrentStage = modesDoc.stage.currentStage.stageName === stageName
      ? { ...modesDoc.stage.currentStage, color }
      : modesDoc.stage.currentStage;

    const updatedStageData = {
      currentStage: updatedCurrentStage,
      allStages: updatedAllStages,
    };

    const updatedModesDoc = {
      ...modesDoc,
      stage: updatedStageData,
    };

    await this._setModesDocument(studyId, updatedModesDoc);
  }

  // Saves the new config for the study. This will overwrite the existing sequence array so that the new sequences are compatible with the new config.
  async saveConfig(config: StudyConfig) {
    // Hash the provided config
    const configHash = await hash(JSON.stringify(config));

    // Push the config to storage and cache it, since it won't change
    const pushConfig = async () => {
      await this._pushToStorage(
        `configs/${configHash}`,
        'config',
        config,
      );
      await this._cacheStorageObject(`configs/${configHash}`, 'config');
    };

    // Firebase: every version of the survey keeps its own config and its own list of sequences, and a visitor only
    // adds what is missing. Nothing is replaced or deleted, so an update does not disturb anybody who is halfway,
    // and a browser that still has the old version cannot switch the study back.
    if (this.getEngine() === 'firebase') {
      this._getFromStorage(`configs/${configHash}`, 'config')
        .then((stored) => (stored && Object.keys(stored).length > 0 ? undefined : pushConfig()))
        .catch((e) => console.warn('Could not store the config:', e));
      return;
    }

    const currentConfigHash = await this._getCurrentConfigHash();

    // Same config as last time: it is already stored. Only check that in the background, so the
    // participant does not wait for it and visitors at the same time do not all upload the same file.
    if (currentConfigHash === configHash) {
      this._getFromStorage(`configs/${configHash}`, 'config')
        .then((stored) => (stored && Object.keys(stored).length > 0 ? undefined : pushConfig()))
        .catch((e) => console.warn('Could not check the stored config:', e));
      return;
    }

    await pushConfig();

    // Clear sequence array and current participant data if the config has changed
    if (currentConfigHash && currentConfigHash !== configHash) {
      try {
        await this._deleteFromStorage('', 'sequenceArray');
      } catch {
        // pass, if this happens, we didn't have a sequence array yet
      }
      await this.clearCurrentParticipantId();
    }

    await this._setCurrentConfigHash(configHash);
  }

  // Gets all configs from the storage engine based on the provided temporary hashes and studyId.
  async getAllConfigsFromHash(tempHashes: string[], studyId: string) {
    const allConfigs = tempHashes.map(async (singleHash) => [singleHash, await this._getFromStorage(`configs/${singleHash}`, 'config', studyId)]);
    const configs = (await Promise.all(allConfigs)) as [string, StudyConfig][];
    return Object.fromEntries(configs);
  }

  // Gets the current participant ID from the URl, localForage, or generates a new one if none exists.
  async getCurrentParticipantId(urlParticipantId?: string) {
    // Prioritize urlParticipantId, don't set it in localForage so our currentParticipantId
    // is not overwritten when we leave analysis mode
    if (urlParticipantId) {
      this.currentParticipantId = urlParticipantId;
      return urlParticipantId;
    }

    // If we already have a currentParticipantId, return it
    if (this.currentParticipantId) {
      return this.currentParticipantId;
    }

    // Next check localForage for currentParticipantId
    if (!this.studyId) {
      throw new Error('Study ID is not set');
    }
    const currentParticipantId = await this.localForage.getItem(
      `${this.collectionPrefix}${this.studyId}/currentParticipantId`,
    );
    if (currentParticipantId) {
      this.currentParticipantId = currentParticipantId as string;
      return currentParticipantId as string;
    }

    // Else, generate new participant id and save it in localForage
    this.currentParticipantId = uuidv4();
    await this.localForage.setItem(
      `${this.collectionPrefix}${this.studyId}/currentParticipantId`,
      this.currentParticipantId,
    );

    return this.currentParticipantId;
  }

  // Clears the current participant ID from localForage and resets the currentParticipantId property.
  // This is used in the next participant logic and triggers a reload after clearing the participant ID.
  async clearCurrentParticipantId() {
    this.currentParticipantId = undefined;
    if (!this.studyId) {
      throw new Error('Study ID is not set');
    }
    return await this.localForage.removeItem(`${this.collectionPrefix}${this.studyId}/currentParticipantId`);
  }

  // Gives the place of a rejected participant to the current one; false when somebody else was first
  protected async _takeFreedPlace(rejected: SequenceAssignment, own: SequenceAssignment): Promise<boolean> {
    // Mark the reject as claimed
    await this._claimSequenceAssignment(rejected.participantId, rejected);
    // Set the participant's sequence assignment document
    await this._createSequenceAssignment(own.participantId, own, false);
    return true;
  }

  // This function is one of the most critical functions in the storage engine.
  // It uses the notion of sequence intents and assignments to determine the current sequence for the participant.
  // It handles rejected participants and allows for reusing a rejected participant's sequence.
  protected async _getSequence() {
    if (!this.currentParticipantId) {
      throw new Error('Participant not initialized');
    }
    if (this.studyId === undefined) {
      throw new Error('Study ID is not set');
    }
    const [existingAssignments, modes, stageData] = await Promise.all([
      this.getAllSequenceAssignments(this.studyId),
      this.getModes(this.studyId),
      this.getStageData(this.studyId),
    ]);
    let sequenceAssignments = existingAssignments;
    const currentStage = stageData.currentStage.stageName;

    // When starting is tried again after a failed call, this participant can already have a place: keep it
    const hasPlace = sequenceAssignments.some((doc) => doc.participantId === this.currentParticipantId && !doc.rejected);

    // Find all rejected documents
    const rejectedDocs = sequenceAssignments
      .filter((doc) => doc.rejected && !doc.claimed);
    let placed = hasPlace;
    if (modes.dataCollectionEnabled) {
      for (let i = 0; i < rejectedDocs.length && !placed; i += 1) {
        // Make the sequence assignment document for the participant
        const participantSequenceAssignmentData: SequenceAssignment = {
          participantId: this.currentParticipantId,
          timestamp: rejectedDocs[i].timestamp, // Use the timestamp of the reject
          rejected: false,
          claimed: false,
          completed: null,
          createdTime: new Date().getTime(), // Placeholder, will be set to server timestamp in cloud engines
          total: 0,
          answered: [],
          isDynamic: false,
          stage: currentStage,
        };
        // eslint-disable-next-line no-await-in-loop
        placed = await this._takeFreedPlace(rejectedDocs[i], participantSequenceAssignmentData);
      }
    }
    if (!placed && modes.dataCollectionEnabled) {
      const timestamp = new Date().getTime();
      const participantSequenceAssignmentData: SequenceAssignment = {
        participantId: this.currentParticipantId,
        timestamp, // Placeholder, will be set to server timestamp in cloud engines
        rejected: false,
        claimed: false,
        completed: null,
        createdTime: timestamp, // Placeholder, will be set to server timestamp in cloud engines
        total: 0,
        answered: [],
        isDynamic: false,
        stage: currentStage,
      };
      await this._createSequenceAssignment(this.currentParticipantId, participantSequenceAssignmentData, true);
    }

    // Query all the intents to get a sequence and find our position in the queue
    sequenceAssignments = await this.getAllSequenceAssignments(this.studyId);

    // Get the latin square
    const sequenceArray = this.loadedSequenceArray ?? await this.getSequenceArray(this.sequenceArrayPrefix.replace('configs/', '') || undefined);
    if (!sequenceArray) {
      throw new Error('Latin square not initialized');
    }

    // Get the current row
    const intentIndex = sequenceAssignments.filter((assignment) => !assignment.rejected).findIndex(
      (assignment) => assignment.participantId === this.currentParticipantId,
    ) % sequenceArray.length;
    if (sequenceArray.length === 0) {
      throw new Error('Something really bad happened with sequence assignment');
    }
    // If index = -1, we probably have data collection disabled. Give a random assignment.
    if (intentIndex === -1) {
      return {
        currentRow: sequenceArray[Math.floor(Math.random() * sequenceArray.length)],
        creationIndex: 1,
      };
    }
    const currentRow = sequenceArray[intentIndex];

    if (!currentRow) {
      throw new Error('Latin square is empty');
    }

    const creationSorted = sequenceAssignments.sort((a, b) => a.createdTime - b.createdTime);

    const creationIndex = creationSorted.findIndex((assignment) => assignment.participantId === this.currentParticipantId) + 1;

    return { currentRow, creationIndex };
  }

  // If the address names a page inside the study, reloads at the plain study link and returns true.
  private goToStudyLink(): boolean {
    if (typeof window === 'undefined' || this.studyId === undefined) return false;
    const pathParts = window.location.pathname.split('/').filter(Boolean);
    const studyIndex = pathParts.indexOf(this.studyId);
    if (studyIndex < 0 || pathParts.length <= studyIndex + 1) return false;
    window.location.replace(`/${pathParts.slice(0, studyIndex + 1).join('/')}${window.location.search}`);
    return true;
  }

  // Initializes or resumes a participant session for the given studyId. This will create a new participant data object if it does not exist, or update the existing one.
  async initializeParticipantSession(
    searchParams: Record<string, string>,
    config: StudyConfig,
    metadata: ParticipantMetadata,
    urlParticipantId?: string,
  ): Promise<ParticipantData> {
    await this.verifyStudyDatabase();

    // Ensure that we have a participantId
    await this.getCurrentParticipantId(urlParticipantId);
    if (!this.currentParticipantId) {
      throw new Error('Participant not initialized');
    }

    if (this.studyId === undefined) {
      throw new Error('Study ID is not set');
    }

    // Someone who finished in this browser starts over as a new participant, also when their file cannot be read
    if (!urlParticipantId && this.readUploadNote().finished) {
      await this.clearCurrentParticipantId();
      if (this.goToStudyLink()) {
        return new Promise<ParticipantData>(() => {}); // the page is reloading at the study link
      }
      return this.initializeParticipantSession(searchParams, config, metadata);
    }

    // Check if the participant has already been initialized
    const [uploadedParticipant, modes, stageData] = await Promise.all([
      this._getFromStorage(
        `participants/${this.currentParticipantId}`,
        'participantData',
      ),
      this.getModes(this.studyId),
      this.getStageData(this.studyId),
    ]);
    const currentStage = stageData.currentStage.stageName;

    // The number saved in this browser belongs to somebody else (an earlier sign-in here): go on as a new participant.
    // Once only, so that a visitor can never go round in circles.
    if (!urlParticipantId && this.ownFileRefused && !this.startedOverAfterRefusal) {
      this.startedOverAfterRefusal = true;
      const ownCopy = this.readTabCopy();
      if (ownCopy && modes.dataCollectionEnabled) {
        // The answers are still in this tab: keep them and go on where the participant was
        this.participantData = ownCopy;
        await this.continueUnderNewNumber();
        await this.uploadParticipantData();
        return this.participantData;
      }
      await this.clearCurrentParticipantId();
      return this.initializeParticipantSession(searchParams, config, metadata);
    }

    // Without an uploaded file (it could not be read, for example on a bad connection) use the copy in this
    // tab, so that the participant does not start again and overwrite their answers
    const copy = urlParticipantId ? null : this.readTabCopy();
    const participant = isParticipantData(uploadedParticipant) || !copy ? uploadedParticipant : copy;

    // This participant has uploaded (more) answers, but they cannot be read now: never start again under the same
    // number, that would replace them with an empty session. Try for a minute, then go on as a new participant.
    if (!urlParticipantId && !isParticipantData(uploadedParticipant)
      && this.readUploadNote().pages > (copy ? countAnswered(copy.answers) : 0)) {
      this.unreadableSince ??= Date.now();
      if (Date.now() - this.unreadableSince < 60000) {
        await new Promise((resolve) => { setTimeout(resolve, 2000); });
      } else {
        this.unreadableSince = null;
        this.removeTabCopy();
        await this.clearCurrentParticipantId();
      }
      return this.initializeParticipantSession(searchParams, config, metadata);
    }
    this.unreadableSince = null;

    if (isParticipantData(participant)) {
      // A completed participant reopening the study link on the same device starts over as a new participant,
      // from the first page. If the address still names a page of the study (e.g. a reload of the thank-you
      // page), go to the plain study link first, so the new survey does not open in the middle.
      if (participant.completed && !urlParticipantId) {
        await this.clearCurrentParticipantId();
        if (this.goToStudyLink()) {
          return new Promise<ParticipantData>(() => {}); // the page is reloading at the study link
        }
        return this.initializeParticipantSession(searchParams, config, metadata);
      }

      // Participant already initialized
      this.participantData = participant;
      if (!urlParticipantId && isParticipantData(uploadedParticipant)) {
        this.writeUploadNote(uploadedParticipant); // what is really there, should the note say something else
      }
      if (copy && countAnswered(copy.answers) > countAnswered(participant.answers)) {
        this.participantData = copy;
        if (modes.dataCollectionEnabled) {
          this._saveAnswers().catch((error: unknown) => {
            console.warn('Failed to upload the data copied in this tab; they are saved again with the next page:', error);
          });
        }
      }
      return this.participantData;
    }

    // A new participant always starts at the first page, also when the address names a later page (a link
    // copied in the middle of the survey, or a page left open while the survey was updated).
    if (!urlParticipantId && this.goToStudyLink()) {
      return new Promise<ParticipantData>(() => {}); // the page is reloading at the study link
    }

    // Looking at an existing participant whose file cannot be read now: never put an empty session in its place
    if (urlParticipantId && !config.uiConfig.urlParticipantIdParam && this.getEngine() === 'firebase') {
      throw new Error('This participant could not be read');
    }

    // Initialize participant
    const participantConfigHash = await hash(JSON.stringify(config));
    const { currentRow, creationIndex } = await this._getSequence();
    this.participantData = {
      participantId: this.currentParticipantId,
      participantConfigHash,
      sequence: currentRow,
      participantIndex: creationIndex,
      answers: {},
      searchParams,
      metadata,
      completed: false,
      rejected: false,
      participantTags: [],
      stage: currentStage,
    };

    if (modes.dataCollectionEnabled) {
      await this._pushToStorage(
        `participants/${this.currentParticipantId}`,
        'participantData',
        this.participantData,
      );
    }

    return this.participantData;
  }

  // Gets all participant IDs for the given studyId
  async getAllParticipantIds(studyId?: string) {
    const studyIdToUse = this.studyId || studyId;
    if (studyIdToUse === undefined) {
      throw new Error('Study ID is not set');
    }
    const sequenceAssignments = await this.getAllSequenceAssignments(studyIdToUse);
    return sequenceAssignments.map((assignment) => assignment.participantId);
  }

  async saveTags(tags: Tag[], tagType: string) {
    await this._pushToStorage(`audio/transcriptAndTags/${tagType}`, 'tags', tags);
  }

  async getTags(tagType: string) {
    return await this._getFromStorage(`audio/transcriptAndTags/${tagType}`, 'tags');
  }

  async getAllParticipantAndTaskTags(authEmail: string, participantId: string) {
    const tags = await this._getFromStorage(`audio/transcriptAndTags/${authEmail}/${participantId}`, 'participantTags');

    if (tags?.participantTags) {
      return tags;
    }

    this.saveAllParticipantAndTaskTags(authEmail, participantId, { participantTags: [], taskTags: {} });

    return { participantTags: [], taskTags: {} };
  }

  async saveAllParticipantAndTaskTags(authEmail: string, participantId: string, participantTags: ParticipantTags) {
    return this._pushToStorage(`audio/transcriptAndTags/${authEmail}/${participantId}`, 'participantTags', participantTags);
  }

  // Gets the participant data for the current participant or a specific participantId.
  async getParticipantData(participantId?: string) {
    await this.verifyStudyDatabase();

    if (this.currentParticipantId === null && !participantId) {
      throw new Error('Participant not initialized');
    }

    const participantData = await this._getFromStorage(
      `participants/${participantId || this.currentParticipantId}`,
      'participantData',
    );

    return isParticipantData(participantData) ? participantData : null;
  }

  // Gets the participant tags for the current participant.
  async getParticipantTags(): Promise<string[]> {
    await this.verifyStudyDatabase();

    const participantData = await this.getParticipantData();
    if (!participantData) {
      throw new Error('Participant not initialized');
    }

    return participantData.participantTags;
  }

  // Adds a participant tag to the current participant.
  async addParticipantTags(tags: string[]) {
    await this.verifyStudyDatabase();
    if (!this.participantData) {
      throw new Error('Participant data not initialized');
    }
    this.participantData.participantTags = [...new Set([...this.participantData.participantTags, ...tags])];

    await this.uploadParticipantData();
  }

  // Removes participant tags from the current participant.
  async removeParticipantTags(tags: string[]): Promise<void> {
    await this.verifyStudyDatabase();

    if (!this.participantData) {
      throw new Error('Participant data not initialized');
    }
    this.participantData.participantTags = this.participantData.participantTags.filter((tag) => !tags.includes(tag));

    await this.uploadParticipantData();
  }

  // Rejects a participant with the given participantId and reason.
  async rejectParticipant(participantId: string, reason: string) {
    const participant = await this._getFromStorage(
      `participants/${participantId}`,
      'participantData',
    );

    try {
      // If the user doesn't exist or is already rejected, return
      if (
        !participant
          || !isParticipantData(participant)
          || participant.rejected
      ) {
        return;
      }

      // set reject flag
      participant.rejected = {
        reason,
        timestamp: new Date().getTime(),
      };
      await this._pushToStorage(
        `participants/${participantId}`,
        'participantData',
        participant,
      );
      await this._rejectParticipantRealtime(participantId);
    } catch (error) {
      console.warn('Error rejecting participant:', error);
    }
  }

  // Rejects the current participant with the given reason.
  async rejectCurrentParticipant(reason: string) {
    if (!this.currentParticipantId) {
      throw new Error('Participant not initialized');
    }

    return await this.rejectParticipant(this.currentParticipantId, reason);
  }

  // Un-rejects a participant with the given participantId.
  async undoRejectParticipant(participantId: string) {
    const participant = await this._getFromStorage(
      `participants/${participantId}`,
      'participantData',
    );

    try {
      // If the user doesn't exist, return
      if (!participant || !isParticipantData(participant)) {
        return;
      }

      // set reject flag to false
      participant.rejected = false;

      await this._pushToStorage(
        `participants/${participantId}`,
        'participantData',
        participant,
      );
      await this._undoRejectParticipantRealtime(participantId);
    } catch (error) {
      console.warn('Error undoing participant rejection:', error);
    }
  }

  // Un-rejects the current participant.
  async undoRejectCurrentParticipant() {
    if (!this.currentParticipantId) {
      throw new Error('Participant not initialized');
    }

    return await this.undoRejectParticipant(this.currentParticipantId);
  }

  // Gets all participant IDs for the current studyId or a provided studyId.
  async getAllParticipantsData(studyId: string) {
    const participantIds = await this.getAllParticipantIds(studyId);
    const participantsData: ParticipantData[] = [];

    const participantPulls = participantIds.map(async (participantId) => {
      const participantData = await this._getFromStorage(
        `participants/${participantId}`,
        'participantData',
        studyId,
      );

      if (isParticipantData(participantData)) {
        participantsData.push(participantData);
      }
    });

    await Promise.all(participantPulls);

    return participantsData;
  }

  async getParticipantsStatusCounts(studyId: string) {
    const sequenceAssignments = await this.getAllSequenceAssignments(studyId);

    const completed = sequenceAssignments.filter((assignment) => assignment.completed && !assignment.rejected).length;
    const rejected = sequenceAssignments.filter((assignment) => assignment.rejected).length;
    const inProgress = sequenceAssignments.length - completed - rejected;
    const minTime = sequenceAssignments.length > 0 ? sequenceAssignments[0].timestamp : null;
    const maxTime = sequenceAssignments.length > 0 ? sequenceAssignments.at(-1)!.timestamp : null;

    return {
      completed,
      rejected,
      inProgress,
      minTime,
      maxTime,
    };
  }

  // The actual logic to save the answers to storage, called by the throttled saveAnswers method
  protected async _saveAnswers() {
    await this.verifyStudyDatabase();

    if (!this.currentParticipantId || this.participantData === undefined) {
      throw new Error('Participant not initialized');
    }

    await this.uploadParticipantData();
  }

  // Uploads the participant data, one upload at a time: an older upload that is still retrying could otherwise
  // arrive after a newer one and overwrite it. A call during an upload is followed by one with the latest data.
  private async uploadParticipantData() {
    if (this.currentUpload) {
      this.uploadAgain = true;
      return this.currentUpload;
    }
    this.currentUpload = (async () => {
      try {
        do {
          this.uploadAgain = false;
          const toUpload = this.participantData!;
          if (this.isBehindOtherTab(toUpload)) {
            return;
          }
          try {
            // eslint-disable-next-line no-await-in-loop
            await this._pushToStorage(
              `participants/${this.currentParticipantId}`,
              'participantData',
              toUpload,
            );
            this.writeUploadNote(toUpload);
          } catch (error) {
            // The sign-in of this browser has changed, so the file is no longer the participant's own
            if ((error as { code?: string })?.code !== 'storage/unauthorized' || this.numberChanges >= 1) throw error;
            // eslint-disable-next-line no-await-in-loop
            await this.continueUnderNewNumber();
            this.uploadAgain = true;
          }
        } while (this.uploadAgain);
      } finally {
        this.currentUpload = null;
      }
    })();
    return this.currentUpload;
  }

  // Goes on with the same answers and the same emails under a new participant number, because the server does not
  // accept changes to the old file any more. The tag tells the analysis to leave out the old, shorter file.
  private async continueUnderNewNumber() {
    const oldData = this.participantData!;
    this.numberChanges += 1;
    const participantId = uuidv4();
    const timestamp = new Date().getTime();
    await this._createSequenceAssignment(participantId, {
      participantId,
      timestamp, // Placeholder, will be set to server timestamp in cloud engines
      rejected: false,
      claimed: false,
      completed: null,
      createdTime: timestamp,
      total: 0,
      answered: [],
      isDynamic: false,
      stage: oldData.stage,
    }, true);
    this.currentParticipantId = participantId;
    await this.localForage.setItem(`${this.collectionPrefix}${this.studyId}/currentParticipantId`, participantId);
    // participantData can have grown in the meantime
    this.participantData = {
      ...this.participantData!,
      participantId,
      participantTags: [...oldData.participantTags, `continued:${oldData.participantId}`],
    };
    this.writeTabCopy(this.participantData);
  }

  // A copy of the participant's data for this browser tab only, written at once on every Next. An upload takes a
  // moment (or fails without a connection); if the page is reloaded before it has finished, the data are taken from
  // here. The browser deletes it when the tab is closed, so no answers stay behind on a shared computer.
  private tabCopyKey() {
    return `${this.collectionPrefix}${this.studyId}/participant-copy`;
  }

  private writeTabCopy(participantData: ParticipantData) {
    const write = (toCopy: ParticipantData) => window.sessionStorage.setItem(this.tabCopyKey(), JSON.stringify(toCopy));
    try {
      write(participantData);
    } catch {
      // Storage is full: keep the answers themselves, without the interaction logs
      try {
        write({
          ...participantData,
          answers: Object.fromEntries(Object.entries(participantData.answers).map(([key, answer]) => [key, {
            ...answer,
            windowEvents: [],
            provenanceGraph: {
              sidebar: undefined, aboveStimulus: undefined, belowStimulus: undefined, stimulus: undefined,
            },
          }])),
        });
      } catch {
        // No session storage in this browser: the upload is the only copy
      }
    }
  }

  private readTabCopy(): ParticipantData | null {
    try {
      const copy = JSON.parse(window.sessionStorage.getItem(this.tabCopyKey()) || 'null');
      return isParticipantData(copy) && copy.participantId === this.currentParticipantId ? copy : null;
    } catch {
      return null; // No (readable) copy
    }
  }

  private removeTabCopy() {
    try {
      window.sessionStorage.removeItem(this.tabCopyKey());
    } catch {
      // No session storage in this browser
    }
  }

  // A note for all tabs of this browser, without any answers: for the last participants in this browser, how many
  // pages have been uploaded and whether they finished. It keeps a tab that is behind, or a session whose file
  // cannot be read, from replacing uploaded answers.
  private uploadNoteKey() {
    return `${this.collectionPrefix}${this.studyId}/uploaded-pages`;
  }

  private readUploadNotes(): { participantId: string; pages: number; finished: boolean }[] {
    try {
      const notes = JSON.parse(window.localStorage.getItem(this.uploadNoteKey()) || '[]');
      return Array.isArray(notes) ? notes : [];
    } catch {
      return []; // No (readable) note
    }
  }

  private readUploadNote() {
    return this.readUploadNotes().find((note) => note.participantId === this.currentParticipantId) ?? { pages: 0, finished: false };
  }

  // Another tab of this browser has uploaded more pages of this participant, or finished
  private isBehindOtherTab({ answers, completed }: ParticipantData) {
    const uploaded = this.readUploadNote();
    return (uploaded.finished && !completed) || uploaded.pages > countAnswered(answers);
  }

  private writeUploadNote(uploaded: ParticipantData) {
    const { participantId } = uploaded;
    const others = this.readUploadNotes().filter((note) => note.participantId !== participantId);
    try {
      window.localStorage.setItem(this.uploadNoteKey(), JSON.stringify([
        ...others.slice(-19),
        { participantId, pages: countAnswered(uploaded.answers), finished: uploaded.completed },
      ]));
    } catch {
      // No local storage in this browser
    }
  }

  // Save the answer into the local participant data and then call the throttled saveAnswers method.
  // The throttled method calls _saveAnswers which is the actual logic to save the answers to storage
  async saveAnswers(answers: ParticipantData['answers']) {
    if (!this.currentParticipantId || this.participantData === undefined) {
      throw new Error('Participant not initialized');
    }
    // The survey is also open in another tab that is further along or finished: saving this older state would
    // overwrite its answers. Open the study link instead, which continues where the other tab is (after this call,
    // because the page moves on to the next address first).
    if (this.isBehindOtherTab({ ...this.participantData, answers })) {
      setTimeout(() => { if (!this.goToStudyLink()) window.location.reload(); }, 0);
      return;
    }

    // Update the local copy of the participant data
    this.participantData = {
      ...this.participantData,
      answers,
    };
    this.writeTabCopy(this.participantData);

    await this.__throttleSaveAnswers(answers);
  }

  // Updates the progress data in the sequence assignment
  async updateProgressData(
    progressData: { total: number; answered: string[]; isDynamic: boolean },
    participantId?: string,
  ) {
    if (!this.studyId) {
      throw new Error('Study ID is not set');
    }

    if (this.getEngine() !== 'firebase') {
      return;
    }

    const targetParticipantId = participantId || this.currentParticipantId;
    if (!targetParticipantId) {
      throw new Error('Participant not initialized');
    }

    // Only these three fields: reading everybody's entry and writing the whole entry back got slower with every
    // participant and could undo "completed" or "rejected"
    await this._updateProgressRealtime(targetParticipantId, progressData);
  }

  protected async _updateProgressRealtime(_participantId: string, _progressData: { total: number; answered: string[]; isDynamic: boolean }): Promise<void> {
    // Only Firebase keeps the progress in its list of participants
  }

  // Verifies if the current participant has completed the study. Checks that the throttled answers are saved and marks the participant as complete if so.
  // The last page calls this every two seconds. Only one check runs at a time, so a repeated save can never
  // land after the participant was marked as completed and undo that.
  async verifyCompletion(): Promise<boolean> {
    if (this.verifyingCompletion) {
      return false;
    }
    this.verifyingCompletion = true;
    try {
      return await this._verifyCompletion();
    } finally {
      this.verifyingCompletion = false;
    }
  }

  private async _verifyCompletion(): Promise<boolean> {
    await this.verifyStudyDatabase();

    if (!this.studyId) {
      throw new Error('Study not initialized');
    }

    if (!this.currentParticipantId) {
      throw new Error('Participant not initialized');
    }

    // Get the participantData
    const participantData = await this.getParticipantData();
    if (!participantData) {
      // Not there, refused, or not readable at this moment: save everything again, then the last page asks again
      await this._saveAnswers();
      return false;
    }

    // Check for remaining assets uploads
    const hasUploadsRemaining = this.uploadingAssetIds.length > 0;
    if (hasUploadsRemaining) {
      return false;
    }

    if (participantData.completed) {
      return true;
    }

    // Get modes
    const modes = await this.getModes(this.studyId);

    const serverEndTime = Object.values(participantData.answers).map((answer) => answer.endTime).reduce((a, b) => Math.max(a, b), 0);
    const localEndTime = Object.values(this.participantData?.answers || {}).map((answer) => answer.endTime).reduce((a, b) => Math.max(a, b), 0);
    if (this.participantData && serverEndTime === localEndTime) {
      this.participantData.completed = true;
      if (modes.dataCollectionEnabled) {
        try {
          await this._completeCurrentParticipantRealtime();
        } catch (error) {
          // The entry in the list was made under an earlier sign-in, or is gone. The file counts, so go on
          if (!['permission-denied', 'not-found'].includes((error as { code?: string })?.code ?? '')) throw error;
        }

        await this.uploadParticipantData();
        await this._cacheStorageObject(
          `participants/${this.currentParticipantId}`,
          'participantData',
        );
      }
      this.removeTabCopy();

      return true;
    }

    // The stored answers are not the latest ones (an upload failed or arrived late): save them again
    await this._saveAnswers();
    return false;
  }

  async getAsset(url:string | null) {
    if (!url) {
      return null;
    }

    const asset = new Promise<string>((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.responseType = 'blob';
      xhr.onload = () => {
        const blob = xhr.response;

        const _url = URL.createObjectURL(blob);

        resolve(_url);
      };
      xhr.open('GET', url);
      xhr.send();
    });

    return asset;
  }

  // Gets the audio for a specific task and participantId.
  async getAudio(
    task: string,
    participantId: string,
  ) {
    const url = await this._getAudioUrl(task, participantId);
    return await this.getAsset(url);
  }

  // Gets the audio download URL
  async getAudioUrl(
    task: string,
    participantId: string,
  ) {
    const url = await this._getAudioUrl(task, participantId);
    if (!url) {
      return null;
    }
    return url;
  }

  // Gets the transcript download URL (currently only supported by Firebase)
  async getTranscriptUrl(
    task: string,
    participantId: string,
  ) {
    if (!this._getTranscriptUrl) {
      return null;
    }

    const url = await this._getTranscriptUrl(task, participantId);
    if (!url) {
      return null;
    }
    return url;
  }

  async saveAsset(
    prefix: string,
    blob: Blob,
    taskName: string,
  ) {
    const assetKey = `${prefix}/${taskName}`;
    const participantKey = `${prefix}/${this.currentParticipantId}`;

    this.uploadingAssetIds.push(assetKey);

    await this._pushToStorage(participantKey, taskName, blob);
    await this._cacheStorageObject(participantKey, taskName);

    this.uploadingAssetIds = this.uploadingAssetIds.filter((id) => id !== assetKey);
  }

  // Saves the audio stream to the storage engine. This method is used to save the audio recorded data from a MediaRecorder stream.
  async saveAudioRecording(
    blob: Blob,
    taskName: string,
  ) {
    return this.saveAsset('audio', blob, taskName);
  }

  // Gets the screen recording for a specific task and participantId.
  async getScreenRecording(
    task: string,
    participantId: string,
  ) {
    const url = await this._getScreenRecordingUrl(task, participantId);
    return this.getAsset(url);
  }

  // Saves the video stream to the storage engine. This method is used to save the screen recorded video data from a MediaRecorder stream.
  async saveScreenRecording(
    blob: Blob,
    taskName: string,
  ) {
    return this.saveAsset('screenRecording', blob, taskName);
  }

  // Gets the sequence array from the storage engine.
  // With Firebase there is one per version of the survey (configHash). Throws when it cannot be read, so that a list
  // that exists is never replaced by a new one.
  async getSequenceArray(configHash?: string) {
    await this.verifyStudyDatabase();

    this.sequenceArrayPrefix = configHash && this.getEngine() === 'firebase' ? `configs/${configHash}` : '';
    const sequenceArrayDocData = await this._getFromStorage(
      this.sequenceArrayPrefix,
      'sequenceArray',
    );

    this.loadedSequenceArray = Array.isArray(sequenceArrayDocData) ? sequenceArrayDocData : null;
    return this.loadedSequenceArray;
  }

  // Sets the sequence array in the storage engine.
  async setSequenceArray(latinSquare: Sequence[], configHash?: string) {
    await this.verifyStudyDatabase();

    this.loadedSequenceArray = null;
    this.sequenceArrayPrefix = configHash && this.getEngine() === 'firebase' ? `configs/${configHash}` : '';
    try {
      await this._pushToStorage(this.sequenceArrayPrefix, 'sequenceArray', latinSquare);
    } catch (error) {
      // Somebody who opened the study at the same moment was first: use that list
      if (!await this.getSequenceArray(configHash)) throw error;
    }
  }

  protected async __testingReset() {
    this.currentParticipantId = undefined;
    this.participantData = undefined;

    this.localForage.setItem(
      `${this.collectionPrefix}${this.studyId}/currentParticipantId`,
      undefined,
    );
  }

  /* Snapshots --------------------------------------------------------- */
  // Creates a snapshot of the current study data. This will copy the current study data to a new directory with a timestamp.
  async createSnapshot(
    studyId: string,
    deleteData: boolean,
  ): Promise<ActionResponse> {
    const sourceName = `${this.collectionPrefix}${studyId}`;
    if (!(await this._directoryExists(`${sourceName}/participants`))) {
      console.warn(`Source directory ${sourceName} does not exist.`);

      return {
        status: 'FAILED',
        error: {
          message:
              'There is currently no data in your study. A snapshot could not be created.',
          title: 'Failed to Create Snapshot.',
        },
      };
    }

    const today = new Date();
    const year = today.getUTCFullYear();
    const month = (today.getUTCMonth() + 1).toString().padStart(2, '0');
    const date = today.getUTCDate().toString().padStart(2, '0');
    const hours = today.getUTCHours().toString().padStart(2, '0');
    const minutes = today.getUTCMinutes().toString().padStart(2, '0');
    const seconds = today.getUTCSeconds().toString().padStart(2, '0');

    const formattedDate = `${year}-${month}-${date}T${hours}:${minutes}:${seconds}`;

    const targetName = `${this.collectionPrefix}${studyId}-snapshot-${formattedDate}`;

    if (this.getEngine() === 'localStorage') {
      await this._copyDirectory(`${sourceName}/`, `${targetName}/`);
    } else {
      // Stop when one file could not be copied: nothing may be deleted without a complete copy
      try {
        await this._copyDirectory(`${sourceName}/configs`, `${targetName}/configs`);
        await this._copyDirectory(`${sourceName}/participants`, `${targetName}/participants`);
        await this._copyDirectory(`${sourceName}/audio`, `${targetName}/audio`);
        await this._copyDirectory(`${sourceName}/screenRecording`, `${targetName}/screenRecording`);
        await this._copyDirectory(sourceName, targetName);
        await this._copyRealtimeData(sourceName, targetName);
      } catch (error) {
        console.error('Error creating snapshot:', error);
        return {
          status: 'FAILED',
          error: {
            message: 'Not every file could be copied, so nothing was deleted. Please try again.',
            title: INCOMPLETE_SNAPSHOT,
          },
        };
      }
    }
    await this._addDirectoryNameToSnapshots(targetName, studyId);

    const createSnapshotSuccessNotifications: RevisitNotification[] = [];
    if (deleteData) {
      const removeSnapshotResponse = await this.removeSnapshotOrLive(sourceName, studyId);
      if (removeSnapshotResponse.status === 'FAILED') {
        createSnapshotSuccessNotifications.push({
          title: removeSnapshotResponse.error.title,
          message: removeSnapshotResponse.error.message,
          color: 'red',
        });
      } else {
        createSnapshotSuccessNotifications.push({
          title: 'Success!',
          message: 'Successfully deleted live data.',
          color: 'green',
        });
      }
    }
    createSnapshotSuccessNotifications.push({
      message: 'Successfully created snapshot',
      title: 'Success!',
      color: 'green',
    });
    return {
      status: 'SUCCESS',
      notifications: createSnapshotSuccessNotifications,
    };
  }

  // Removes a snapshot or live data from the storage engine. This will delete the directory and all its contents, including the configs and participants directories.
  async removeSnapshotOrLive(
    targetName: string,
    studyId: string,
  ): Promise<ActionResponse> {
    const deletionTarget = targetName.startsWith(this.collectionPrefix) ? targetName : `${this.collectionPrefix}${targetName}`;
    try {
      if (this.getEngine() === 'localStorage') {
        await this._deleteDirectory(`${deletionTarget}/`);
      } else {
        await this._deleteDirectory(`${deletionTarget}/configs`);
        await this._deleteDirectory(`${deletionTarget}/participants`);
        await this._deleteDirectory(`${deletionTarget}/audio`);
        await this._deleteDirectory(`${deletionTarget}/screenRecording`);
        await this._deleteDirectory(deletionTarget);
        await this._deleteRealtimeData(deletionTarget);
      }

      await this._removeDirectoryNameFromSnapshots(deletionTarget, studyId);

      return {
        status: 'SUCCESS',
        notifications: [
          {
            message: 'Successfully deleted snapshot or live data.',
            title: 'Success!',
            color: 'green',
          },
        ],
      };
    } catch {
      return {
        status: 'FAILED',
        error: {
          title: 'Failed to delete live data or snapshot',
          message:
              'There was an unspecified error when trying to remove a snapshot or live data.',
        },
      };
    }
  }

  // Restores a snapshot to the live data directory.
  async restoreSnapshot(
    studyId: string,
    snapshotName: string,
  ): Promise<ActionResponse> {
    const originalName = `${this.collectionPrefix}${studyId}`;
    // Snapshot current collection
    const successNotifications: RevisitNotification[] = [];
    try {
      const createSnapshotResponse = await this.createSnapshot(studyId, true);
      if (createSnapshotResponse.status === 'FAILED' && createSnapshotResponse.error.title === INCOMPLETE_SNAPSHOT) {
        return createSnapshotResponse; // the live data are not safe yet: do not write over them
      }
      if (createSnapshotResponse.status === 'FAILED') {
        console.warn('No live data to capture.');
        successNotifications.push({
          title: createSnapshotResponse.error.title,
          message: createSnapshotResponse.error.message,
          color: 'yellow',
        });
      } else {
        successNotifications.push({
          title: 'Success!',
          message: 'Successfully created snapshot of live data.',
          color: 'green',
        });
      }

      await this._copyDirectory(
        `${snapshotName}/configs`,
        `${originalName}/configs`,
      );
      await this._copyDirectory(
        `${snapshotName}/participants`,
        `${originalName}/participants`,
      );
      await this._copyDirectory(
        `${snapshotName}/audio`,
        `${originalName}/audio`,
      );
      await this._copyDirectory(
        `${snapshotName}/screenRecording`,
        `${originalName}/screenRecording`,
      );
      await this._copyDirectory(snapshotName, originalName);
      await this._copyRealtimeData(snapshotName, originalName);
      successNotifications.push({
        message: 'Successfully restored snapshot to live data.',
        title: 'Success!',
        color: 'green',
      });
      return {
        status: 'SUCCESS',
        notifications: successNotifications,
      };
    } catch (error) {
      console.error('Error trying to delete a snapshot', error);
      return {
        status: 'FAILED',
        error: {
          title: 'Failed to restore a snapshot fully.',
          message:
              'There was an unspecified error when trying to restore this snapshot.',
        },
      };
    }
  }

  // Renames a snapshot in the metadata
  async renameSnapshot(
    key: string,
    newName: string,
    studyId: string,
  ): Promise<ActionResponse> {
    try {
      await this._changeDirectoryNameInSnapshots(key, newName, studyId);
      return {
        status: 'SUCCESS',
        notifications: [
          {
            message: 'Successfully renamed snapshot.',
            title: 'Success!',
            color: 'green',
          },
        ],
      };
    } catch (error) {
      console.error('Error renaming collection in metadata', error);
      return {
        status: 'FAILED',
        error: {
          title: 'Failed to Rename Snapshot.',
          message: 'There was an error when trying to rename the snapshot.',
        },
      };
    }
  }
}

export type UserManagementData = { authentication?: { isEnabled: boolean }; adminUsers?: { adminUsersList: StoredUser[] } };

// A StorageEngine that is specifically designed to work with cloud storage solutions like Firebase, Supabase, etc.
// It extends the StorageEngine class and provides additional methods for cloud storage operations (such as authentication, snapshots, etc.).
export abstract class CloudStorageEngine extends StorageEngine {
  protected cloudEngine = true;

  protected userManagementData: UserManagementData = {};

  /*
  * PRIMITIVE METHODS
  * These methods are provided by the storage engine implementation and are used by the higher-level methods.
  */
  /* User management ----------------------------------------------------- */
  // Gets the user management data for the given key. This is used to get the authentication state or admin users list.
  abstract getUserManagementData<T extends 'authentication' | 'adminUsers'>(key: T): Promise<(T extends 'authentication' ? { isEnabled: boolean } : { adminUsersList: StoredUser[] }) | undefined>;

  // Updates the user management data for the given key. This is used to update the authentication state or admin users list.
  protected abstract _updateAdminUsersList(adminUsers: { adminUsersList: StoredUser[] }): Promise<void>;

  // Changes the authentication state of the storage engine. This will enable or disable authentication for the storage engine.
  abstract changeAuth(bool: boolean): Promise<void>;

  // Adds an admin user to the storage engine. The user is identified by their email and UID.
  abstract addAdminUser(user: StoredUser): Promise<void>;

  // Removes the admin user with the given email from the storage engine.
  abstract removeAdminUser(email: string): Promise<void>;

  abstract login(): Promise<StoredUser | null | void>;

  abstract unsubscribe(callback: (user: StoredUser | null) => Promise<void>): () => void;

  abstract logout(): Promise<void>;

  /*
  * HIGHER-LEVEL METHODS
  * These methods are used by the application to interact with the storage engine and provide consistent behavior across different storage engines.
  * They are built on top of the primitive methods and provide a more user-friendly interface.
  */
  /* User management --------------------------------------------------- */
  // Gets the user management data for the given key. This is used to get the authentication
  async validateUser(user: UserWrapped | null, refresh = false) {
    if (refresh) {
      this.userManagementData = {};
    }

    if (user?.user) {
      // Case 1: Database exists
      const authInfo = await this.getUserManagementData('authentication');
      if (authInfo?.isEnabled) {
        const adminUsers = await this.getUserManagementData('adminUsers');
        if (adminUsers && adminUsers.adminUsersList) {
          const adminUsersObject = Object.fromEntries(
            adminUsers.adminUsersList.map((storedUser: StoredUser) => [
              storedUser.email,
              storedUser.uid,
            ]),
          );
          // Verifies that, if the user has signed in and thus their UID is added to the Firestore, that the current UID matches the Firestore entries UID. Prevents impersonation (otherwise, users would be able to alter email to impersonate).
          const isAdmin = user.user.email
            && (adminUsersObject[user.user.email] === user.user.uid
              || adminUsersObject[user.user.email] === null);
          if (isAdmin) {
            // Add UID to user in collection if not existent.
            if (user.user.email && adminUsersObject[user.user.email] === null) {
              const adminUser: StoredUser | undefined = adminUsers.adminUsersList.find(
                (u: StoredUser) => u.email === user.user!.email,
              );
              if (adminUser) {
                adminUser.uid = user.user.uid;
              }
              await this._updateAdminUsersList(adminUsers);
            }
            return true;
          }
          return false;
        }
      }
      return true;
    }
    return false;
  }
}

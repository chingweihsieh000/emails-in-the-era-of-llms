/**
 * Email assignment for the relevance x category study (ChingWei Hsieh).
 *
 * ReVISit "dynamic block": ReVISit calls this function before every email trial in the
 * block and shows the component it returns. Returning { component: null } ends the block.
 *
 * Design (per participant):
 *   1. Every participant sees each of the 6 topics once, 2 emails per category
 *      (benign, human-written phishing, AI-generated phishing).
 *   2. The first three topics (housing, healthcare, travel) get the categories in the order
 *      PERMUTATIONS[k], the last three (education, employment, shopping) in the order
 *      PERMUTATIONS[(k + 3) % 6]. The rotation index k (0-5) comes from which copy of the
 *      email instructions page ReVISit assigned (Latin square, balanced across participants).
 *      Over the 6 rotations every topic appears in every category equally often, so all
 *      18 emails are shown equally often.
 *   3. The 6 emails are shown in random order.
 *
 * Relevance is not used to choose the emails; it is rated on every email page
 * ("The content of this email could potentially be relevant to me."). The plan is deterministic for a given participant
 * (seeded by the start time of the instructions page), so it is identical on every call.
 *
 * The chosen topic and category, the rotation and the position are passed as parameters
 * and stored with each answer, so the analysis can read them from the export.
 */
import { JumpFunctionParameters, JumpFunctionReturnVal } from '../../../store/types';

export const TOPICS = ['housing', 'healthcare', 'travel', 'education', 'employment', 'shopping'];
export const CATEGORIES = ['benign', 'phishing-human', 'phishing-llm-generated'];
// All 6 orders of the 3 categories.
export const PERMUTATIONS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

const STUDY_ID = 'relevance-phishing-study';
const ROTATION_PREFIX = 'email-instructions-r';
const TRIAL_COMPONENT = 'email-trial';

export interface PlannedEmail {
  topic: string;
  category: string;
  rotation: number;
}

/* eslint-disable no-bitwise -- mulberry32 needs bit operations */
// Small seeded random number generator (mulberry32), so the plan is reproducible.
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* eslint-enable no-bitwise */

function shuffle<T>(items: T[], rng: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Pure planning logic (also used by the test script). */
export function planEmails(rotation: number, seed: number): PlannedEmail[] {
  const rng = makeRng(seed);
  const firstPerm = PERMUTATIONS[rotation % 6];
  const secondPerm = PERMUTATIONS[(rotation + 3) % 6];

  const plan: PlannedEmail[] = TOPICS.map((topic, i) => ({
    topic,
    category: CATEGORIES[(i < 3 ? firstPerm : secondPerm)[i % 3]],
    rotation,
  }));
  return shuffle(plan, rng);
}

export default function assign({ answers, currentStep, currentBlock }: JumpFunctionParameters<never>): JumpFunctionReturnVal {
  // How many emails of this block have already been answered?
  const done = Object.entries(answers)
    .filter(([key, value]) => key.startsWith(`${currentBlock}_${currentStep}_`) && value.endTime > -1)
    .length;
  if (done >= 6) {
    return { component: null };
  }

  // Find the instructions page of this participant (one of the rotated copies): the completed one, or,
  // if its answer was lost, the assigned one, so that the emails are never skipped.
  const copies = Object.entries(answers).filter(([key]) => key.startsWith(ROTATION_PREFIX));
  const instructions = copies.find(([, value]) => value.endTime > -1) ?? copies[0];
  if (!instructions) {
    return { component: null }; // should not happen: the instructions page comes first
  }
  const [key, entry] = instructions;
  const rotation = Number(key.slice(ROTATION_PREFIX.length).split('_')[0]) || 0;

  const plan = planEmails(rotation, Math.floor(Number(entry.startTime) || 1));
  const item = plan[done];

  return {
    component: TRIAL_COMPONENT,
    parameters: {
      emailDataPath: `${STUDY_ID}/assets/emails/${item.category}-${item.topic}.json`,
      topic: item.topic,
      category: item.category,
      rotation: item.rotation,
      position: done + 1,
    },
  };
}

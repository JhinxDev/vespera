import type { LearningCategory, LearningConfidence, LearningStatus } from "../../types";

export const CATEGORY_WORDS: Record<LearningCategory, string> = {
  hook: "Opening",
  topic: "Topic",
  pacing: "Pacing",
  visual: "Picture",
  packaging: "Title and cover",
  distribution: "Where it goes",
  experiment: "Experiment",
};

export const CONFIDENCE_WORDS: Record<LearningConfidence, string> = {
  high: "Sure",
  medium: "Fairly sure",
  low: "A first guess",
};

export const STATUS_WORDS: Record<LearningStatus, string> = {
  active: "In use",
  testing: "Being tested",
  retired: "Retired",
};

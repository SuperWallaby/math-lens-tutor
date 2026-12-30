import type { LearningProfile } from "./types";

/** 허브·훈련 탭용 — 차트·학부모 payload 제외. 홈 슬라이드용 해당 학년 단원만 포함. */
export type LearningProfileSummary = Pick<
  LearningProfile,
  "grade" | "stats" | "mission" | "training" | "curriculumUnits"
> & {
  insight: Pick<
    LearningProfile["insight"],
    | "levelLabel"
    | "masteryScore"
    | "totalAttempts"
    | "accuracy"
    | "weakConcepts"
    | "recentFeedback"
  >;
};

export function toLearningProfileSummary(
  profile: LearningProfile,
): LearningProfileSummary {
  const {
    levelLabel,
    masteryScore,
    totalAttempts,
    accuracy,
    weakConcepts,
    recentFeedback,
  } = profile.insight;
  return {
    grade: profile.grade,
    stats: profile.stats,
    mission: profile.mission,
    training: profile.training,
    curriculumUnits: profile.curriculumUnits,
    insight: {
      levelLabel,
      masteryScore,
      totalAttempts,
      accuracy,
      weakConcepts,
      recentFeedback,
    },
  };
}

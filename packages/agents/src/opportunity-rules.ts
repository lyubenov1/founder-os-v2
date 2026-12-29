/* Pure rules of the opportunity pipeline: stages, experiment states, scoring. */

export const PIPELINE_STAGES = [
  "captured",
  "screening",
  "researching",
  "validating",
  "validated",
] as const;
export const STAGES = [
  ...PIPELINE_STAGES,
  "venture",
  "parked",
  "rejected",
] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export type Stage = (typeof STAGES)[number];

const isPipeline = (stage: Stage): stage is PipelineStage =>
  (PIPELINE_STAGES as readonly Stage[]).includes(stage);

/**
 * The stages a decision may move to. Forward one step, back to any earlier
 * stage, parked or rejected from anywhere. Reopening returns to the stage held
 * before, or an earlier one, so parking cannot skip a step. Only a validated
 * opportunity becomes a venture, and then it keeps that stage.
 */
export function stageTargets(
  stage: Stage,
  resumeStage: PipelineStage | null,
): Stage[] {
  if (stage === "venture") return [];
  const targets: Stage[] = isPipeline(stage)
    ? PIPELINE_STAGES.filter((target, index) => {
        const at = PIPELINE_STAGES.indexOf(stage);
        return index < at || index === at + 1;
      })
    : PIPELINE_STAGES.slice(
        0,
        PIPELINE_STAGES.indexOf(resumeStage ?? "captured") + 1,
      );
  if (stage === "validated") targets.push("venture");
  for (const aside of ["parked", "rejected"] as const) {
    if (stage !== aside) targets.push(aside);
  }
  return targets;
}

/** Stages counted as open: still in the pipeline and not yet validated. */
export const OPEN_STAGES = PIPELINE_STAGES.filter((s) => s !== "validated");

export const EXPERIMENT_STATES = [
  "draft",
  "planned",
  "running",
  "completed",
  "abandoned",
] as const;
export type ExperimentState = (typeof EXPERIMENT_STATES)[number];

const EXPERIMENT_TARGETS: Record<ExperimentState, ExperimentState[]> = {
  draft: ["planned", "abandoned"],
  planned: ["running", "abandoned"],
  running: ["completed", "abandoned"],
  completed: [],
  abandoned: [],
};

export function experimentTargets(state: ExperimentState): ExperimentState[] {
  return EXPERIMENT_TARGETS[state];
}

export const OPPORTUNITY_DIMENSIONS = [
  "pain",
  "willingness_to_pay",
  "reach",
  "feasibility",
  "structural_growth",
  "expansion",
  "bootstrappability",
] as const;
export type OpportunityDimension = (typeof OPPORTUNITY_DIMENSIONS)[number];
export type Weights = Record<OpportunityDimension, number>;
export type DimensionScores = Record<
  OpportunityDimension,
  { score: number | null; reason: string }
>;

export const DEFAULT_WEIGHTS: Weights = {
  pain: 25,
  willingness_to_pay: 20,
  reach: 15,
  feasibility: 15,
  structural_growth: 10,
  expansion: 10,
  bootstrappability: 5,
};
export const DEFAULT_WEIGHTS_VERSION = 1;

/** Whole percentages that total 100. */
export function validWeights(weights: Weights) {
  const values = OPPORTUNITY_DIMENSIONS.map((dimension) => weights[dimension]);
  return (
    values.every((value) => Number.isInteger(value) && value >= 0) &&
    values.reduce((sum, value) => sum + value, 0) === 100
  );
}

/**
 * The weighted mean over the scored dimensions, with the share of the weight
 * they carry. Unknown dimensions are left out, never counted as zero.
 */
export function summarizeScore(dimensions: DimensionScores, weights: Weights) {
  let weighted = 0;
  let scoredWeight = 0;
  const unknown: OpportunityDimension[] = [];
  for (const dimension of OPPORTUNITY_DIMENSIONS) {
    const { score } = dimensions[dimension];
    if (score === null) {
      unknown.push(dimension);
      continue;
    }
    weighted += score * weights[dimension];
    scoredWeight += weights[dimension];
  }
  return {
    mean: scoredWeight === 0 ? null : weighted / scoredWeight,
    scoredWeight,
    unknown,
  };
}

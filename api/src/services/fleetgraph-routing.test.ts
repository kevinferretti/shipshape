import { describe, expect, it } from 'vitest';
import { classifyFleetGraphUseCase } from './fleetgraph.js';

describe('classifyFleetGraphUseCase', () => {
  it.each([
    ['weekly_plan', 'How is the workload?', 'weekly_plan_quality'],
    ['weekly_retro', 'Does this include evidence?', 'retro_evidence_check'],
    ['project', 'Give me the director risk summary', 'director_risk_summary'],
    ['program', 'What is the portfolio rollup?', 'director_risk_summary'],
    ['issue', 'Who owns this?', 'contextual_chat'],
  ])('routes %s questions to %s', (documentType, message, expected) => {
    expect(classifyFleetGraphUseCase(documentType, message)).toBe(expected);
  });
});

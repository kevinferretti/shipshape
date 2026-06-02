import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  PlugforgeMvpDemoPage,
  createFallbackPkceChallenge,
  mvpRequirements,
  postMvpProofItems,
} from './PlugforgeMvpDemoPage';

describe('PlugforgeMvpDemoPage', () => {
  it('renders the PRD MVP hard gates without TTFE as a hard gate', () => {
    render(<PlugforgeMvpDemoPage />);

    expect(screen.getByRole('heading', { name: 'Hard gates' })).toBeInTheDocument();
    expect(screen.getByText('10 hard gates')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'TTFE is the signature challenge, not the MVP gate.' })).toBeInTheDocument();

    expect(mvpRequirements).toHaveLength(10);
    expect(mvpRequirements.map((requirement) => requirement.title)).toEqual([
      'OAuth app registration',
      'Authorization Code + PKCE',
      'Bearer token middleware',
      'Documents resource',
      'Consistent ApiError shape',
      'ScopeRegistry as data',
      'Generated OpenAPI 3.1',
      'Typed SDK skeleton',
      'Regression guardrails',
      'Public deployment proof',
    ]);
    expect(mvpRequirements.some((requirement) => /ttfe|time-to-first-event/i.test(requirement.title))).toBe(false);
  });

  it('keeps TTFE in the post-MVP proof section', () => {
    expect(postMvpProofItems.some((item) => /ttfe|verified webhook/i.test(item))).toBe(true);
  });

  it('generates the RFC 7636 S256 PKCE challenge with the fallback hash', () => {
    expect(createFallbackPkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });

  it('shows the OAuth callback capture when redirected back with an authorization code', () => {
    window.history.pushState({}, '', '/plugforge/mvp?code=ship_code_123&state=mvp-demo-test');

    render(<PlugforgeMvpDemoPage />);

    expect(screen.getByRole('heading', { name: 'Authorization code captured' })).toBeInTheDocument();
    expect(screen.getByText('ship_code_123')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Exchange for token' })).toBeInTheDocument();
  });
});

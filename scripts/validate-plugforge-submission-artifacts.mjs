import { access, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const root = process.cwd();

const requiredFiles = [
  "docs/plugforge-submission/README.md",
  "docs/plugforge-submission/demo-video-runbook.md",
  "docs/plugforge-submission/social-post.md",
  "docs/plugforge-submission/webhook-arrival-evidence.md",
];

const requiredText = new Map([
  [
    "docs/plugforge-submission/README.md",
    [
      "runbook and checklist preparation only",
      "artifact gap",
      "Until these links exist, PRD 40/42 remains open.",
      "Do not mark issue #63 or PRD 40/42 resolved based only on this packet.",
      "not as closing issue #63.",
      "Demo video URL: [DEMO_VIDEO_URL]",
      "Webhook terminal evidence URL: [WEBHOOK_EVIDENCE_URL]",
    ],
  ],
  [
    "docs/plugforge-submission/demo-video-runbook.md",
    [
      "Target length: 3-5 minutes",
      "ship webhooks tail --once",
      "developer portal",
    ],
  ],
  [
    "docs/plugforge-submission/social-post.md",
    ["@GauntletAI", "[DEMO_VIDEO_URL]", "[WEBHOOK_EVIDENCE_URL]"],
  ],
  [
    "docs/plugforge-submission/webhook-arrival-evidence.md",
    ["document.created", "verified", "pnpm drill ttfe"],
  ],
]);

const failures = [];
const markdownLinkPattern = /\[[^\]]+\]\(([^)]+)\)/g;

for (const file of requiredFiles) {
  const absolutePath = path.join(root, file);

  try {
    await access(absolutePath);
  } catch {
    failures.push(`Missing required artifact file: ${file}`);
    continue;
  }

  const contents = await readFile(absolutePath, "utf8");
  for (const needle of requiredText.get(file) ?? []) {
    if (!contents.includes(needle)) {
      failures.push(`Missing "${needle}" in ${file}`);
    }
  }

  for (const match of contents.matchAll(markdownLinkPattern)) {
    const target = match[1];
    if (
      target.startsWith("http://") ||
      target.startsWith("https://") ||
      target.startsWith("mailto:") ||
      target.startsWith("#")
    ) {
      continue;
    }

    const localTarget = target.split("#", 1)[0];
    if (localTarget === "") {
      continue;
    }

    const resolvedTarget = path.resolve(
      path.dirname(absolutePath),
      localTarget,
    );
    if (!resolvedTarget.startsWith(root + path.sep)) {
      failures.push(`Local link escapes repository root in ${file}: ${target}`);
      continue;
    }

    try {
      await access(resolvedTarget);
    } catch {
      failures.push(`Broken local link in ${file}: ${target}`);
    }
  }
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}

console.log(
  "Plugforge submission evidence intake packet is present and internally linkable; final PRD 40/42 evidence links remain operator-owned.",
);

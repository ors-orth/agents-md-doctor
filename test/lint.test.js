const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { detectProject } = require("../src/detect");
const { generateCodexReviewWorkflow } = require("../src/generate");
const { lintProject } = require("../src/lint");

test("reports missing package scripts referenced by AGENTS.md", () => {
  const root = tempDir();
  writeJson(path.join(root, "package.json"), {
    scripts: {
      test: "node --test",
    },
  });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "- Lint: `npm run lint`\n");

  const report = lintProject(detectProject(root));

  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0].message, /missing package\.json script `lint`/);
});

test("warns on vague instructions", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "- 必要に応じてテストしてください。\n");

  const report = lintProject(detectProject(root));

  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0].message, /too vague/);
});

test("reports dangerous Codex workflow settings", () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  fs.writeFileSync(
    path.join(root, ".github", "workflows", "codex.yml"),
    `
on:
  pull_request_target:
jobs:
  review:
    permissions:
      contents: write
    steps:
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          sandbox: danger-full-access
          safety-strategy: unsafe
      - run: git push
`,
  );

  const report = lintProject(detectProject(root));

  assert(report.errors.some((entry) => entry.message.includes("pull_request_target")));
  assert(report.errors.some((entry) => entry.message.includes("danger-full-access")));
  assert(report.errors.some((entry) => entry.message.includes("safety-strategy: unsafe")));
  assert(report.errors.some((entry) => entry.message.includes("pushes changes automatically")));
  assert(report.warnings.some((entry) => entry.message.includes("contents: write")));
});

test("accepts generated Codex review workflow security settings", () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  fs.writeFileSync(path.join(root, ".github", "workflows", "codex-review.yml"), generateCodexReviewWorkflow());

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
});

test("warns on incomplete Codex review workflow security settings", () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  fs.writeFileSync(
    path.join(root, ".github", "workflows", "codex-review.yml"),
    `
on:
  pull_request:
jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v6
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review this PR title: \${{ github.event.pull_request.title }}"
  post_feedback:
    permissions:
      pull-requests: write
    steps:
      - run: echo "posting feedback"
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert(report.warnings.some((entry) => entry.message.includes("persist-credentials: false")));
  assert(report.warnings.some((entry) => entry.message.includes("does not set `sandbox:`")));
  assert(report.warnings.some((entry) => entry.message.includes("does not set `safety-strategy:`")));
  assert(report.warnings.some((entry) => entry.message.includes("Codex execution job has `pull-requests: write`")));
  assert(report.warnings.some((entry) => entry.message.includes("pull request title/body/comment or commit message")));
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("pull-requests: write")).length,
    1,
  );
});

test("warns for each checkout step missing persist credentials false", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  review:
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/checkout@v6
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt-file: .github/codex/prompts/review.md
          sandbox: read-only
          safety-strategy: drop-sudo
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("persist-credentials: false")).length,
    1,
  );
});

test("warns when Codex step is missing sandbox and safety strategy despite unrelated text", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  unrelated:
    runs-on: ubuntu-latest
    steps:
      - run: echo "sandbox: read-only safety-strategy: drop-sudo"
  review:
    permissions:
      contents: read
    steps:
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt-file: .github/codex/prompts/review.md
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert(report.warnings.some((entry) => entry.message.includes("does not set `sandbox:`")));
  assert(report.warnings.some((entry) => entry.message.includes("does not set `safety-strategy:`")));
});

test("warns on direct untrusted pull request and commit prompt text", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  review:
    permissions:
      contents: read
    steps:
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review title \${{ github.event.pull_request.title }}"
          sandbox: read-only
          safety-strategy: drop-sudo
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review body \${{ github.event.pull_request.body }}"
          sandbox: read-only
          safety-strategy: drop-sudo
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review comment \${{ github.event.comment.body }}"
          sandbox: read-only
          safety-strategy: drop-sudo
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review head commit \${{ github.event.head_commit.message }}"
          sandbox: read-only
          safety-strategy: drop-sudo
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review commit \${{ github.event.commits[0].message }}"
          sandbox: read-only
          safety-strategy: drop-sudo
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("pull request title/body/comment or commit message")).length,
    5,
  );
});

test("warns when prompt uses env variable derived from pull request body", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  review:
    permissions:
      contents: read
    steps:
      - uses: openai/codex-action@v1
        env:
          PR_BODY: \${{ github.event.pull_request.body }}
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt: "Review $PR_BODY"
          sandbox: read-only
          safety-strategy: drop-sudo
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("pull request title/body/comment or commit message")).length,
    1,
  );
});

test("warns when block scalar prompt includes pull request body", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  review:
    permissions:
      contents: read
    steps:
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.SOME_OPENAI_API_KEY }}
          prompt: |
            Review \${{ github.event.pull_request.body }}
          sandbox: read-only
          safety-strategy: drop-sudo
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("pull request title/body/comment or commit message")).length,
    1,
  );
});

test("warns when folded scalar prompt includes pull request title", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  review:
    permissions:
      contents: read
    steps:
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.CODEX_OPENAI_API_KEY }}
          prompt: >
            Review title
            \${{ github.event.pull_request.title }}
          sandbox: read-only
          safety-strategy: drop-sudo
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("pull request title/body/comment or commit message")).length,
    1,
  );
});

test("warns when path-only Codex workflow is missing sandbox and safety strategy", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-maintenance.yml",
    `
on:
  workflow_dispatch:
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - run: echo "codex maintenance"
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert(report.warnings.some((entry) => entry.message.includes("does not set `sandbox:`")));
  assert(report.warnings.some((entry) => entry.message.includes("does not set `safety-strategy:`")));
});

test("does not warn on unrelated non-Codex workflow missing sandbox and safety strategy", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "ci.yml",
    `
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
});

test("allows pull request write permission in separate feedback job", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# AGENTS.md\n");
  writeWorkflow(
    root,
    "codex-review.yml",
    `
on:
  pull_request:
jobs:
  codex:
    permissions:
      contents: read
    steps:
      - uses: openai/codex-action@v1
        with:
          openai-api-key: \${{ secrets.OPENAI_API_KEY }}
          prompt-file: .github/codex/prompts/review.md
          sandbox: read-only
          safety-strategy: drop-sudo
  post_feedback:
    permissions:
      pull-requests: write
    steps:
      - run: echo "posting feedback"
`,
  );

  const report = lintProject(detectProject(root));

  assert.deepEqual(report.errors, []);
  assert.equal(
    report.warnings.filter((entry) => entry.message.includes("pull-requests: write")).length,
    0,
  );
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agents-md-doctor-"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeWorkflow(root, name, text) {
  const workflowsDir = path.join(root, ".github", "workflows");
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.writeFileSync(path.join(workflowsDir, name), text);
}

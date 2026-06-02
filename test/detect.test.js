const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { COMMAND_KINDS, detectProject, parseMakeTargets } = require("../src/detect");

test("detects npm scripts from package.json", () => {
  const root = tempDir();
  writeJson(path.join(root, "package.json"), {
    scripts: {
      lint: "eslint .",
      test: "node --test",
      build: "tsc -p tsconfig.json",
    },
  });

  const project = detectProject(root);

  assert.deepEqual(project.commands.lint.map((entry) => entry.command), ["npm run lint"]);
  assert.deepEqual(project.commands.test.map((entry) => entry.command), ["npm run test"]);
  assert.deepEqual(project.commands.build.map((entry) => entry.command), ["npm run build"]);
});

test("detects make targets", () => {
  const targets = parseMakeTargets(`
.PHONY: lint test
lint:
\tnpm run lint
test:
\tnpm test
build: lint
\tnpm run build
`);

  assert.deepEqual([...targets].sort(), ["build", "lint", "test"]);
});

test("detects Python tools from pyproject.toml", () => {
  const root = tempDir();
  fs.writeFileSync(
    path.join(root, "pyproject.toml"),
    `
[project]
dependencies = ["pytest", "ruff", "mypy"]

[tool.ruff]
line-length = 100
`,
  );

  const project = detectProject(root);

  assert(project.commands.install.some((entry) => entry.command === "python -m pip install -e ."));
  assert(project.commands.test.some((entry) => entry.command === "python -m pytest"));
  assert(project.commands.lint.some((entry) => entry.command === "ruff check ."));
  assert(project.commands.lint.some((entry) => entry.command === "mypy ."));
});

test("detects Rust commands from Cargo.toml", () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "Cargo.toml"), "[package]\nname = \"sample\"\nversion = \"0.1.0\"\n");

  const project = detectProject(root);

  assert(project.commands.test.some((entry) => entry.command === "cargo test"));
  assert(project.commands.build.some((entry) => entry.command === "cargo build"));
});

test("detects clear commands from GitHub Actions run steps", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - run: npm ci
      - run: pnpm install --frozen-lockfile
      - run: npm run lint
      - run: pnpm run lint
      - run: yarn lint
      - run: make lint
      - run: cargo clippy
      - run: ruff check .
      - run: npm test
      - run: npm run test
      - run: pnpm test
      - run: make test
      - run: cargo test
      - run: pytest
      - run: uv run pytest
      - run: npm run build
      - run: pnpm build
      - run: make build
      - run: cargo build
      - run: python -m build
      - run: uv build
      - run: echo "skip"
      - run: git fetch origin main
      - run: git push origin HEAD
      - run: npm install left-pad
      - run: |
          if [ -n "$OPENAI_API_KEY" ]; then
            echo "has_openai_api_key=true" >> "$GITHUB_OUTPUT"
          fi
`,
  );
  writeWorkflow(
    root,
    "setup.yaml",
    `
name: Setup
jobs:
  setup:
    runs-on: ubuntu-latest
    steps:
      - run: bun install
      - run: yarn install
`,
  );

  const project = detectProject(root);

  assert.deepEqual(commandNames(project.commands.install), [
    "bun install",
    "npm ci",
    "pnpm install --frozen-lockfile",
    "yarn install",
  ]);
  assert.deepEqual(commandNames(project.commands.lint), [
    "cargo clippy",
    "make lint",
    "npm run lint",
    "pnpm run lint",
    "ruff check .",
    "yarn lint",
  ]);
  assert.deepEqual(commandNames(project.commands.test), [
    "cargo test",
    "make test",
    "npm run test",
    "npm test",
    "pnpm test",
    "pytest",
    "uv run pytest",
  ]);
  assert.deepEqual(commandNames(project.commands.build), [
    "cargo build",
    "make build",
    "npm run build",
    "pnpm build",
    "python -m build",
    "uv build",
  ]);

  const workflowCommand = project.commands.test.find((entry) => entry.command === "uv run pytest");
  assert.equal(workflowCommand.confidence, "medium");
  assert.equal(workflowCommand.source, ".github/workflows/ci.yml:run");

  const allCommands = COMMAND_KINDS.flatMap((kind) => commandNames(project.commands[kind]));
  assert(!allCommands.includes("echo \"skip\""));
  assert(!allCommands.includes("git fetch origin main"));
  assert(!allCommands.includes("git push origin HEAD"));
  assert(!allCommands.includes("npm install left-pad"));
});

test("does not duplicate commands already detected from package.json", () => {
  const root = tempDir();
  writeJson(path.join(root, "package.json"), {
    scripts: {
      lint: "eslint .",
      test: "node --test",
      build: "tsc",
    },
  });
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint
      - run: npm run test
      - run: npm run build
`,
  );

  const project = detectProject(root);

  assert.deepEqual(project.commands.lint.filter((entry) => entry.command === "npm run lint"), [
    {
      command: "npm run lint",
      source: "package.json:scripts.lint",
      confidence: "high",
      reason: "eslint .",
    },
  ]);
  assert.deepEqual(commandNames(project.commands.test), ["npm run test"]);
  assert.deepEqual(commandNames(project.commands.build), ["npm run build"]);
});

test("does not detect commands after changing directories in workflow run blocks", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: |
          cd packages/web
          npm test
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
});

test("does not detect conditional commands in workflow run blocks", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: |
          if [ "$RUN_TESTS" = "1" ]; then
            npm test
          fi
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
});

test("does not detect workflow run commands with a step working directory", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Test web package
        working-directory: packages/web
        run: npm test
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
});

test("does not detect action input run values as workflow commands", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: example/action@v1
        with:
          run: npm test
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
});

test("detects run fields directly under named workflow steps", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Test root package
        run: npm test
`,
  );

  const project = detectProject(root);

  assert.deepEqual(commandNames(project.commands.test), ["npm test"]);
});

test("does not detect run values in strategy matrix include entries", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  ci:
    strategy:
      matrix:
        include:
          - run: npm test
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
  assert.deepEqual(commandNames(project.commands.lint), ["npm run lint"]);
});

test("does not detect run fields in non-steps list items", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  ci:
    strategy:
      matrix:
        include:
          - name: fake command
            run: npm test
    runs-on: ubuntu-latest
    steps:
      - name: Lint root package
        run: npm run lint
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
  assert.deepEqual(commandNames(project.commands.lint), ["npm run lint"]);
});

test("does not detect workflow commands when workflow defaults set a working directory", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
defaults:
  run:
    working-directory: packages/web
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
});

test("does not detect workflow commands when job defaults set a working directory", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  web:
    defaults:
      run:
        working-directory: packages/web
    runs-on: ubuntu-latest
    steps:
      - run: npm test
  api:
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint
`,
  );

  const project = detectProject(root);

  assert(!commandNames(project.commands.test).includes("npm test"));
  assert.deepEqual(commandNames(project.commands.lint), ["npm run lint"]);
});

test("detects single simple commands in workflow run blocks", () => {
  const root = tempDir();
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: |
          # Run root tests
          npm test
`,
  );

  const project = detectProject(root);

  assert.deepEqual(commandNames(project.commands.test), ["npm test"]);
});

test("keeps higher confidence commands when deduping workflow detections", () => {
  const root = tempDir();
  fs.writeFileSync(
    path.join(root, "pyproject.toml"),
    `
[project]
name = "sample"
version = "0.1.0"
`,
  );
  writeWorkflow(
    root,
    "ci.yml",
    `
name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: python -m build
`,
  );

  const project = detectProject(root);
  const buildCommand = project.commands.build.find((entry) => entry.command === "python -m build");

  assert.deepEqual(buildCommand, {
    command: "python -m build",
    source: ".github/workflows/ci.yml:run",
    confidence: "medium",
    reason: "GitHub Actions run command.",
  });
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

function commandNames(commands) {
  return commands.map((entry) => entry.command);
}

const path = require("node:path");
const {
  directoryExists,
  fileExists,
  listFilesRecursive,
  readJsonIfExists,
  readTextIfExists,
} = require("./files");

const COMMAND_KINDS = ["install", "lint", "test", "build"];
const CONFIDENCE_PRIORITY = { high: 3, medium: 2, low: 1 };
const SHELL_CONTROL_WORDS = new Set(["case", "do", "done", "else", "elif", "esac", "fi", "for", "if", "then", "while"]);
const MAKE_OPTIONS_WITH_VALUE = new Set(["-C", "-f", "--directory", "--file", "--makefile"]);

function detectProject(root) {
  const project = {
    root,
    files: [],
    packageJson: undefined,
    pyproject: undefined,
    cargoToml: undefined,
    makefile: undefined,
    workflows: [],
    commands: Object.fromEntries(COMMAND_KINDS.map((kind) => [kind, []])),
    scriptNames: new Set(),
    makeTargets: new Set(),
  };

  detectPackageJson(project);
  detectPyproject(project);
  detectCargo(project);
  detectMakefile(project);
  detectGithubActions(project);

  for (const kind of COMMAND_KINDS) {
    project.commands[kind] = dedupeCommands(project.commands[kind]).sort(compareCommands);
  }

  return project;
}

function detectPackageJson(project) {
  const filePath = path.join(project.root, "package.json");
  const packageJson = readJsonIfExists(filePath);
  if (!packageJson) {
    return;
  }

  project.files.push("package.json");
  project.packageJson = packageJson;

  const scripts = packageJson.scripts || {};
  for (const name of Object.keys(scripts)) {
    project.scriptNames.add(name);
  }

  const manager = detectNodePackageManager(project.root, packageJson);
  addCommand(project, "install", `${manager} install`, "package.json", "high", "Install Node.js dependencies.");

  addPackageScript(project, "lint", manager, scripts, ["lint", "typecheck", "format:check"]);
  addPackageScript(project, "test", manager, scripts, ["test", "test:ci", "test:unit"]);
  addPackageScript(project, "build", manager, scripts, ["build"]);
}

function detectNodePackageManager(root, packageJson) {
  if (typeof packageJson.packageManager === "string") {
    if (packageJson.packageManager.startsWith("pnpm@")) return "pnpm";
    if (packageJson.packageManager.startsWith("yarn@")) return "yarn";
    if (packageJson.packageManager.startsWith("bun@")) return "bun";
    if (packageJson.packageManager.startsWith("npm@")) return "npm";
  }
  if (fileExists(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fileExists(path.join(root, "yarn.lock"))) return "yarn";
  if (fileExists(path.join(root, "bun.lock")) || fileExists(path.join(root, "bun.lockb"))) return "bun";
  return "npm";
}

function addPackageScript(project, kind, manager, scripts, candidates) {
  for (const scriptName of candidates) {
    if (Object.prototype.hasOwnProperty.call(scripts, scriptName)) {
      const command = manager === "npm" ? `npm run ${scriptName}` : `${manager} run ${scriptName}`;
      addCommand(project, kind, command, `package.json:scripts.${scriptName}`, "high", scripts[scriptName]);
    }
  }
}

function detectPyproject(project) {
  const filePath = path.join(project.root, "pyproject.toml");
  const text = readTextIfExists(filePath);
  if (!text) {
    return;
  }

  project.files.push("pyproject.toml");
  project.pyproject = { text, runner: detectPythonRunner(project.root, text) };
  const runner = project.pyproject.runner;
  addCommand(project, "install", pythonInstallCommand(runner), "pyproject.toml", "medium", "Install Python dependencies.");

  if (hasPyTool(text, "pytest")) {
    addCommand(project, "test", pythonRunCommand(runner, "pytest"), "pyproject.toml", "medium", "pytest appears in pyproject.toml.");
  }

  if (hasPyTool(text, "ruff")) {
    addCommand(project, "lint", pythonRunCommand(runner, "ruff check ."), "pyproject.toml", "medium", "ruff appears in pyproject.toml.");
  }
  if (hasPyTool(text, "black")) {
    addCommand(project, "lint", pythonRunCommand(runner, "black --check ."), "pyproject.toml", "medium", "black appears in pyproject.toml.");
  }
  if (hasPyTool(text, "mypy")) {
    addCommand(project, "lint", pythonRunCommand(runner, "mypy ."), "pyproject.toml", "medium", "mypy appears in pyproject.toml.");
  }

  if (/\[build-system\]|\[project\]|\[tool\.poetry\]/.test(text)) {
    addCommand(project, "build", pythonBuildCommand(runner), "pyproject.toml", "low", "Python build metadata was found.");
  }
}

function detectPythonRunner(root, text) {
  if (fileExists(path.join(root, "uv.lock")) || /\[tool\.uv\]/.test(text)) return "uv";
  if (fileExists(path.join(root, "poetry.lock")) || /\[tool\.poetry\]/.test(text)) return "poetry";
  if (fileExists(path.join(root, "pdm.lock")) || /\[tool\.pdm\]/.test(text)) return "pdm";
  return "python";
}

function hasPyTool(text, tool) {
  const escaped = escapeRegExp(tool);
  return new RegExp(`\\[tool\\.${escaped}(\\.|\\])`, "i").test(text)
    || new RegExp(`["']${escaped}([<>=~! ].*)?["']`, "i").test(text)
    || new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

function pythonInstallCommand(runner) {
  if (runner === "uv") return "uv sync";
  if (runner === "poetry") return "poetry install";
  if (runner === "pdm") return "pdm install";
  return "python -m pip install -e .";
}

function pythonRunCommand(runner, command) {
  if (runner === "uv") return `uv run ${command}`;
  if (runner === "poetry") return `poetry run ${command}`;
  if (runner === "pdm") return `pdm run ${command}`;
  return command.startsWith("pytest") ? "python -m pytest" : command;
}

function pythonBuildCommand(runner) {
  if (runner === "uv") return "uv build";
  if (runner === "poetry") return "poetry build";
  if (runner === "pdm") return "pdm build";
  return "python -m build";
}

function detectCargo(project) {
  const filePath = path.join(project.root, "Cargo.toml");
  const text = readTextIfExists(filePath);
  if (!text) {
    return;
  }

  project.files.push("Cargo.toml");
  project.cargoToml = { text };
  addCommand(project, "test", "cargo test", "Cargo.toml", "high", "Run Rust tests.");
  addCommand(project, "lint", "cargo fmt --all -- --check", "Cargo.toml", "medium", "Check Rust formatting.");
  addCommand(
    project,
    "lint",
    "cargo clippy --all-targets --all-features -- -D warnings",
    "Cargo.toml",
    "medium",
    "Run Rust clippy lints.",
  );
  addCommand(project, "build", "cargo build", "Cargo.toml", "high", "Build Rust package.");
}

function detectMakefile(project) {
  const name = ["Makefile", "makefile"].find((candidate) => fileExists(path.join(project.root, candidate)));
  if (!name) {
    return;
  }

  const text = readTextIfExists(path.join(project.root, name));
  project.files.push(name);
  project.makefile = { name, text };

  for (const target of parseMakeTargets(text)) {
    project.makeTargets.add(target);
  }

  addMakeCommand(project, "lint", ["lint", "check", "typecheck"]);
  addMakeCommand(project, "test", ["test", "test-ci", "test-all"]);
  addMakeCommand(project, "build", ["build"]);
}

function parseMakeTargets(text) {
  const targets = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*:(?!=)/);
    if (match && !match[1].includes(".")) {
      targets.add(match[1]);
    }
  }
  return targets;
}

function addMakeCommand(project, kind, candidates) {
  for (const target of candidates) {
    if (project.makeTargets.has(target)) {
      addCommand(project, kind, `make ${target}`, `${project.makefile.name}:${target}`, "high", "Make target exists.");
    }
  }
}

function detectGithubActions(project) {
  const workflowsDir = path.join(project.root, ".github", "workflows");
  if (!directoryExists(workflowsDir)) {
    return;
  }

  const workflowFiles = listFilesRecursive(workflowsDir, (filePath) => /\.(ya?ml)$/i.test(filePath));
  for (const filePath of workflowFiles) {
    const relativePath = path.relative(project.root, filePath).replaceAll(path.sep, "/");
    const text = readTextIfExists(filePath) || "";
    const runCommands = extractWorkflowRunCommands(text);
    project.files.push(relativePath);
    project.workflows.push({
      path: relativePath,
      text,
      runCommands,
    });

    for (const command of runCommands) {
      const detected = detectWorkflowRunCommand(command);
      if (detected) {
        addCommand(
          project,
          detected.kind,
          detected.command,
          `${relativePath}:run`,
          "medium",
          "GitHub Actions run command.",
        );
      }
    }
  }
}

function extractWorkflowRunCommands(text) {
  const commands = [];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const run = parseWorkflowRunLine(lines[index]);
    if (!run) {
      continue;
    }

    const blockEnd = run.isBlock ? workflowBlockEnd(lines, index, run.keyIndent) : index;
    const step = workflowStepBounds(lines, index, run);
    if (
      !isWorkflowStepRunField(run, step)
      || hasDefaultWorkingDirectoryForRun(lines, index)
      || hasWorkingDirectoryInStep(lines, step, index, blockEnd)
    ) {
      index = blockEnd;
      continue;
    }

    if (run.isBlock) {
      const command = simpleWorkflowBlockCommand(lines.slice(index + 1, blockEnd + 1));
      if (command) {
        commands.push(command);
      }
      index = blockEnd;
      continue;
    }

    if (run.value) {
      commands.push(run.value);
    }
  }

  return commands;
}

function parseWorkflowRunLine(line) {
  const match = line.match(/^(\s*)(-\s*)?run:\s*(.*?)\s*$/);
  if (!match) {
    return undefined;
  }

  const value = match[3].trim();
  if (!value) {
    return undefined;
  }

  return {
    isBlock: isYamlBlockScalar(value),
    keyIndent: match[1].length + (match[2] ? match[2].length : 0),
    startsStep: Boolean(match[2]),
    value,
  };
}

function isYamlBlockScalar(value) {
  return /^[|>][-+]?(?:\s+#.*)?$/.test(value);
}

function workflowBlockEnd(lines, runIndex, keyIndent) {
  let contentIndent;
  let end = runIndex;

  for (let cursor = runIndex + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor];
    if (line.trim() === "") {
      end = cursor;
      continue;
    }

    const indent = leadingSpaces(line);
    if (contentIndent === undefined) {
      if (indent <= keyIndent) {
        break;
      }
      contentIndent = indent;
    } else if (indent < contentIndent) {
      break;
    }

    end = cursor;
  }

  return end;
}

function workflowStepBounds(lines, runIndex, run) {
  if (run.startsStep) {
    const stepIndent = leadingSpaces(lines[runIndex]);
    return {
      start: runIndex,
      end: workflowStepEnd(lines, runIndex, stepIndent),
      directFieldIndent: run.keyIndent,
      isStep: isWorkflowStepsListItem(lines, runIndex, stepIndent),
      stepIndent,
    };
  }

  for (let cursor = runIndex - 1; cursor >= 0; cursor -= 1) {
    const line = lines[cursor];
    if (line.trim() === "") {
      continue;
    }

    const indent = leadingSpaces(line);
    if (indent >= run.keyIndent) {
      continue;
    }

    if (/^\s*-\s+/.test(line)) {
      return {
        start: cursor,
        end: workflowStepEnd(lines, cursor, indent),
        directFieldIndent: listItemKeyIndent(line),
        isStep: isWorkflowStepsListItem(lines, cursor, indent),
        stepIndent: indent,
      };
    }
    break;
  }

  return {
    start: workflowMapStart(lines, runIndex, run.keyIndent),
    end: workflowMapEnd(lines, runIndex, run.keyIndent),
    directFieldIndent: run.keyIndent,
    isStep: false,
    stepIndent: run.keyIndent,
  };
}

function isWorkflowStepRunField(run, step) {
  return step.isStep && (run.startsStep || run.keyIndent === step.directFieldIndent);
}

function isWorkflowStepsListItem(lines, itemIndex, itemIndent) {
  return parentYamlKey(lines, itemIndex, itemIndent) === "steps";
}

function parentYamlKey(lines, index, childIndent) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const trimmed = lines[cursor].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    if (leadingSpaces(lines[cursor]) >= childIndent) {
      continue;
    }

    return yamlKeyName(lines[cursor]);
  }
  return undefined;
}

function workflowStepEnd(lines, stepStart, stepIndent) {
  for (let cursor = stepStart + 1; cursor < lines.length; cursor += 1) {
    if (lines[cursor].trim() !== "" && leadingSpaces(lines[cursor]) <= stepIndent) {
      return cursor - 1;
    }
  }
  return lines.length - 1;
}

function listItemKeyIndent(line) {
  const match = line.match(/^(\s*)(-\s+)/);
  return match ? match[1].length + match[2].length : leadingSpaces(line);
}

function workflowMapStart(lines, runIndex, keyIndent) {
  for (let cursor = runIndex - 1; cursor >= 0; cursor -= 1) {
    if (lines[cursor].trim() !== "" && leadingSpaces(lines[cursor]) < keyIndent) {
      return cursor + 1;
    }
  }
  return 0;
}

function workflowMapEnd(lines, runIndex, keyIndent) {
  for (let cursor = runIndex + 1; cursor < lines.length; cursor += 1) {
    if (lines[cursor].trim() !== "" && leadingSpaces(lines[cursor]) < keyIndent) {
      return cursor - 1;
    }
  }
  return lines.length - 1;
}

function hasDefaultWorkingDirectoryForRun(lines, runIndex) {
  return hasWorkflowDefaultWorkingDirectory(lines) || hasJobDefaultWorkingDirectory(lines, runIndex);
}

function hasWorkflowDefaultWorkingDirectory(lines) {
  for (let index = 0; index < lines.length; index += 1) {
    if (leadingSpaces(lines[index]) === 0 && yamlKeyName(lines[index]) === "defaults") {
      if (hasDefaultRunWorkingDirectory(lines, index, yamlBlockEnd(lines, index, 0))) {
        return true;
      }
    }
  }
  return false;
}

function hasJobDefaultWorkingDirectory(lines, runIndex) {
  const job = workflowJobBounds(lines, runIndex);
  if (!job || job.fieldIndent === undefined) {
    return false;
  }

  for (let index = job.start + 1; index <= job.end; index += 1) {
    if (leadingSpaces(lines[index]) === job.fieldIndent && yamlKeyName(lines[index]) === "defaults") {
      if (hasDefaultRunWorkingDirectory(lines, index, yamlBlockEnd(lines, index, job.fieldIndent))) {
        return true;
      }
    }
  }
  return false;
}

function workflowJobBounds(lines, runIndex) {
  for (let index = 0; index < lines.length; index += 1) {
    if (leadingSpaces(lines[index]) !== 0 || yamlKeyName(lines[index]) !== "jobs") {
      continue;
    }

    const jobsEnd = yamlBlockEnd(lines, index, 0);
    if (runIndex <= index || runIndex > jobsEnd) {
      continue;
    }

    const jobIndent = directChildIndent(lines, index, jobsEnd, 0);
    if (jobIndent === undefined) {
      return undefined;
    }

    for (let cursor = index + 1; cursor <= jobsEnd; cursor += 1) {
      if (leadingSpaces(lines[cursor]) !== jobIndent || !yamlKeyName(lines[cursor])) {
        continue;
      }

      const jobEnd = yamlBlockEnd(lines, cursor, jobIndent);
      if (runIndex >= cursor && runIndex <= jobEnd) {
        return {
          start: cursor,
          end: jobEnd,
          fieldIndent: directChildIndent(lines, cursor, jobEnd, jobIndent),
          indent: jobIndent,
        };
      }
    }
  }

  return undefined;
}

function hasDefaultRunWorkingDirectory(lines, defaultsStart, defaultsEnd) {
  for (let index = defaultsStart + 1; index <= defaultsEnd; index += 1) {
    if (yamlKeyName(lines[index]) !== "run") {
      continue;
    }

    const runIndent = leadingSpaces(lines[index]);
    const runEnd = yamlBlockEnd(lines, index, runIndent);
    for (let cursor = index + 1; cursor <= runEnd; cursor += 1) {
      if (leadingSpaces(lines[cursor]) > runIndent && yamlKeyName(lines[cursor]) === "working-directory") {
        return true;
      }
    }
  }
  return false;
}

function yamlBlockEnd(lines, start, indent) {
  for (let cursor = start + 1; cursor < lines.length; cursor += 1) {
    if (lines[cursor].trim() !== "" && leadingSpaces(lines[cursor]) <= indent) {
      return cursor - 1;
    }
  }
  return lines.length - 1;
}

function directChildIndent(lines, start, end, parentIndent) {
  for (let index = start + 1; index <= end; index += 1) {
    if (lines[index].trim() !== "" && leadingSpaces(lines[index]) > parentIndent) {
      return leadingSpaces(lines[index]);
    }
  }
  return undefined;
}

function yamlKeyName(line) {
  const match = line.match(/^\s*(?:-\s*)?([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/);
  return match ? match[1] : undefined;
}

function hasWorkingDirectoryInStep(lines, step, runIndex, blockEnd) {
  for (let index = step.start; index <= step.end; index += 1) {
    if (index > runIndex && index <= blockEnd) {
      continue;
    }
    if (/^\s*(?:-\s*)?working-directory\s*:/.test(lines[index])) {
      return true;
    }
  }
  return false;
}

function simpleWorkflowBlockCommand(lines) {
  const commands = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    commands.push(trimmed);
    if (commands.length > 1) {
      return undefined;
    }
  }
  return commands[0];
}

function detectWorkflowRunCommand(command) {
  const normalized = normalizeWorkflowRunCommand(command);
  if (!normalized) {
    return undefined;
  }

  const words = splitShellWords(normalized);
  if (!words || words.length === 0) {
    return undefined;
  }

  const commandWords = stripEnvAssignments(words);
  if (commandWords.length === 0 || isShellControlWord(commandWords[0])) {
    return undefined;
  }

  const kind = workflowCommandKind(commandWords);
  return kind ? { kind, command: normalized } : undefined;
}

function normalizeWorkflowRunCommand(command) {
  let normalized = command.trim();
  if (!normalized) {
    return undefined;
  }

  normalized = stripOuterQuotes(normalized);
  normalized = stripTrailingShellComment(normalized).trim().replace(/\s+/g, " ");

  if (
    !normalized
    || normalized.endsWith("\\")
    || /(?:&&|\|\||[;|<>`])/.test(normalized)
    || normalized.includes("$(")
  ) {
    return undefined;
  }

  return normalized;
}

function stripOuterQuotes(value) {
  if (value.length < 2) {
    return value;
  }
  const first = value[0];
  const last = value[value.length - 1];
  return (first === last && (first === "\"" || first === "'")) ? value.slice(1, -1) : value;
}

function stripTrailingShellComment(value) {
  let quote = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) {
        quote = "";
      }
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index);
    }
  }
  return value;
}

function splitShellWords(value) {
  const words = [];
  let current = "";
  let quote = "";

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) {
        quote = "";
      } else {
        current += char;
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) {
        words.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }

  if (quote) {
    return undefined;
  }
  if (current) {
    words.push(current);
  }
  return words;
}

function stripEnvAssignments(words) {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[index])) {
    index += 1;
  }
  return words.slice(index);
}

function isShellControlWord(word) {
  return SHELL_CONTROL_WORDS.has(word);
}

function workflowCommandKind(words) {
  return nodeWorkflowCommandKind(words)
    || makeWorkflowCommandKind(words)
    || cargoWorkflowCommandKind(words)
    || pythonWorkflowCommandKind(words);
}

function nodeWorkflowCommandKind(words) {
  const [manager, subcommand] = words;

  if (
    manager === "npm"
    && (subcommand === "ci" || subcommand === "install")
    && hasOnlyOptionArguments(words.slice(2))
  ) {
    return "install";
  }
  if (
    (manager === "pnpm" || manager === "yarn" || manager === "bun")
    && subcommand === "install"
    && hasOnlyOptionArguments(words.slice(2))
  ) {
    return "install";
  }

  if (manager === "npm") {
    if (subcommand === "test") {
      return "test";
    }
    if (subcommand === "run") {
      return scriptCommandKind(words[2]);
    }
    return undefined;
  }

  if (manager === "pnpm" || manager === "yarn") {
    const scriptName = subcommand === "run" ? words[2] : subcommand;
    return scriptCommandKind(scriptName);
  }

  if (manager === "bun") {
    if (subcommand === "test") {
      return "test";
    }
    if (subcommand === "run") {
      return scriptCommandKind(words[2]);
    }
  }

  return undefined;
}

function scriptCommandKind(scriptName) {
  if (scriptName === "lint") return "lint";
  if (scriptName === "test") return "test";
  if (scriptName === "build") return "build";
  return undefined;
}

function hasOnlyOptionArguments(args) {
  return args.every((arg) => arg.startsWith("-"));
}

function makeWorkflowCommandKind(words) {
  if (words[0] !== "make") {
    return undefined;
  }

  const target = makeTarget(words.slice(1));
  if (target === "lint") return "lint";
  if (target === "test") return "test";
  if (target === "build") return "build";
  return undefined;
}

function makeTarget(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.includes("=")) {
      continue;
    }
    if (MAKE_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return arg;
  }
  return undefined;
}

function cargoWorkflowCommandKind(words) {
  if (words[0] !== "cargo") {
    return undefined;
  }
  if (words[1] === "clippy") return "lint";
  if (words[1] === "test") return "test";
  if (words[1] === "build") return "build";
  return undefined;
}

function pythonWorkflowCommandKind(words) {
  if (words[0] === "ruff" && words[1] === "check") {
    return "lint";
  }
  if (words[0] === "pytest") {
    return "test";
  }
  if (words[0] === "python" && words[1] === "-m") {
    if (words[2] === "pytest") return "test";
    if (words[2] === "build") return "build";
  }
  if (words[0] === "uv") {
    if (words[1] === "build") return "build";
    if (words[1] === "run" && words[2] === "pytest") return "test";
    if (words[1] === "run" && words[2] === "ruff" && words[3] === "check") return "lint";
  }
  return undefined;
}

function leadingSpaces(line) {
  const match = line.match(/^ */);
  return match ? match[0].length : 0;
}

function addCommand(project, kind, command, source, confidence, reason) {
  project.commands[kind].push({ command, source, confidence, reason });
}

function dedupeCommands(commands) {
  const indexesByCommand = new Map();
  const result = [];
  for (const command of commands) {
    const existingIndex = indexesByCommand.get(command.command);
    if (existingIndex === undefined) {
      indexesByCommand.set(command.command, result.length);
      result.push(command);
      continue;
    }

    const existing = result[existingIndex];
    if (confidencePriority(command) > confidencePriority(existing)) {
      result[existingIndex] = command;
    }
  }
  return result;
}

function compareCommands(a, b) {
  const rank = { high: 0, medium: 1, low: 2 };
  return rank[a.confidence] - rank[b.confidence] || a.command.localeCompare(b.command);
}

function confidencePriority(command) {
  return CONFIDENCE_PRIORITY[command.confidence] || 0;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  COMMAND_KINDS,
  detectProject,
  detectNodePackageManager,
  parseMakeTargets,
};

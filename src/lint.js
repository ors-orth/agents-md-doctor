const path = require("node:path");
const { fileExists, readTextIfExists } = require("./files");

const COMMAND_PATTERN = /`([^`\n]+)`/g;
const VAGUE_PATTERNS = [
  /as needed/i,
  /best effort/i,
  /do the right thing/i,
  /etc\./i,
  /if necessary/i,
  /make it good/i,
  /properly/i,
  /適宜/,
  /必要に応じて/,
  /いい感じ/,
  /ちゃんと/,
  /よしなに/,
  /適切に/,
];
const CHECKOUT_ACTION_PATTERN = /^actions\/checkout@/i;
const CODEX_ACTION_PATTERN = /^openai\/codex-action@/i;
const OPENAI_API_KEY_SECRET_PATTERN = /secrets\.[A-Z0-9_]*OPENAI[A-Z0-9_]*API[A-Z0-9_]*KEY/i;
const UNTRUSTED_EVENT_PATTERN =
  /github\.event\.(?:pull_request\.(?:title|body)|comment\.body|head_commit\.message|commits(?:\[[^\]]+\]|\.\*|\.[A-Za-z0-9_-]+)?\.message)/i;

function lintProject(project) {
  const errors = [];
  const warnings = [];

  lintAgentsMarkdown(project, errors, warnings);
  lintCodexPrompt(project, errors, warnings);
  lintWorkflows(project, errors, warnings);

  return { errors, warnings };
}

function lintAgentsMarkdown(project, errors, warnings) {
  const relativePath = "AGENTS.md";
  const filePath = path.join(project.root, relativePath);
  const text = readTextIfExists(filePath);

  if (!text) {
    warnings.push(issue("warning", relativePath, undefined, "`AGENTS.md` was not found. Run `agents-md-doctor init`."));
    return;
  }

  lintVagueLanguage(relativePath, text, warnings);
  lintCommands(project, relativePath, text, errors, warnings);
}

function lintCodexPrompt(project, errors, warnings) {
  const relativePath = ".github/codex/prompts/review.md";
  const text = readTextIfExists(path.join(project.root, relativePath));
  if (!text) {
    return;
  }

  lintVagueLanguage(relativePath, text, warnings);
  lintCommands(project, relativePath, text, errors, warnings);

  const risky = [
    /push commits?/i,
    /git push/i,
    /apply patches?/i,
    /modify files?/i,
    /fix .* automatically/i,
  ];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (risky.some((pattern) => pattern.test(line)) && !/do not|don't/i.test(line)) {
      warnings.push(
        issue(
          "warning",
          relativePath,
          index + 1,
          "Review prompt appears to allow automatic changes. Keep Codex review read-only unless explicitly intended.",
        ),
      );
    }
  });
}

function lintWorkflows(project, errors, warnings) {
  for (const workflow of project.workflows) {
    const text = workflow.text;
    const jobs = workflowJobBlocks(text);
    const steps = jobs.flatMap((job) => job.steps);
    const checkoutSteps = steps.filter((step) => stepUsesAction(step, CHECKOUT_ACTION_PATTERN));
    const codexSteps = steps.filter((step) => stepUsesAction(step, CODEX_ACTION_PATTERN));
    const isCodexWorkflow = codexSteps.length > 0 || /codex/i.test(workflow.path);
    const usesOpenAiSecret = codexSteps.some((step) => codexStepUsesOpenAiSecret(step));

    if (/pull_request_target\s*:/.test(text) && (isCodexWorkflow || usesOpenAiSecret)) {
      errors.push(
        issue(
          "error",
          workflow.path,
          findLine(text, /pull_request_target\s*:/),
          "`pull_request_target` with Codex or OpenAI secrets can expose secrets to untrusted PR code. Use `pull_request` unless you have a hardened design.",
        ),
      );
    }

    if (isCodexWorkflow && /contents:\s*write/.test(text)) {
      warnings.push(
        issue(
          "warning",
          workflow.path,
          findLine(text, /contents:\s*write/),
          "Codex review workflow has `contents: write`. Review jobs should not need repository write access.",
        ),
      );
    }

    if (isCodexWorkflow) {
      for (const step of checkoutSteps) {
        const withBlock = stepMappingBlock(step, "with");
        const persistCredentials = mappingValue(withBlock, "persist-credentials");
        if (!persistCredentials || !/^['"]?false['"]?$/i.test(persistCredentials.value)) {
          warnings.push(
            issue(
              "warning",
              workflow.path,
              step.startLine,
              "Codex review workflow uses `actions/checkout` without `persist-credentials: false`.",
            ),
          );
        }
      }
    }

    for (const step of codexSteps) {
      const withBlock = stepMappingBlock(step, "with");
      const sandbox = mappingValue(withBlock, "sandbox");
      const safetyStrategy = mappingValue(withBlock, "safety-strategy");

      if (!sandbox) {
        warnings.push(
          issue(
            "warning",
            workflow.path,
            step.startLine,
            "Codex review workflow does not set `sandbox:`. Use an explicit sandbox, preferably `read-only` for review workflows.",
          ),
        );
      } else if (/^['"]?danger-full-access['"]?$/i.test(sandbox.value)) {
        errors.push(
          issue(
            "error",
            workflow.path,
            sandbox.line,
            "Codex workflow uses `sandbox: danger-full-access`. Use `read-only` for review workflows.",
          ),
        );
      }

      if (!safetyStrategy) {
        warnings.push(
          issue(
            "warning",
            workflow.path,
            step.startLine,
            "Codex review workflow does not set `safety-strategy:`. Keep `drop-sudo` or an unprivileged user on hosted runners.",
          ),
        );
      } else if (/^['"]?unsafe['"]?$/i.test(safetyStrategy.value)) {
        errors.push(
          issue(
            "error",
            workflow.path,
            safetyStrategy.line,
            "Codex workflow uses `safety-strategy: unsafe`. Keep `drop-sudo` or an unprivileged user on hosted runners.",
          ),
        );
      }

      const untrustedPrompt = codexStepUntrustedPrompt(step);
      if (codexStepUsesOpenAiSecret(step) && untrustedPrompt) {
        warnings.push(
          issue(
            "warning",
            workflow.path,
            untrustedPrompt.line,
            "Codex prompt appears to mix `OPENAI_API_KEY` with pull request title/body/comment or commit message data.",
          ),
        );
      }
    }

    if (isCodexWorkflow && codexSteps.length === 0) {
      lintPathOnlyCodexWorkflowSecurity(workflow, warnings, errors);
    }

    for (const job of jobs) {
      if (job.steps.some((step) => stepUsesAction(step, CODEX_ACTION_PATTERN))) {
        const pullRequestsWrite = jobPermissionValue(job, "pull-requests");
        if (pullRequestsWrite && /^['"]?write['"]?$/i.test(pullRequestsWrite.value)) {
          warnings.push(
            issue(
              "warning",
              workflow.path,
              pullRequestsWrite.line,
              "Codex execution job has `pull-requests: write`. Move PR comment posting to a separate job.",
            ),
          );
        }
      }
    }

    if (isCodexWorkflow && /\bgit push\b/.test(text)) {
      errors.push(
        issue(
          "error",
          workflow.path,
          findLine(text, /\bgit push\b/),
          "Codex review workflow pushes changes automatically. Keep review workflows read-only.",
        ),
      );
    }
  }
}

function workflowJobBlocks(text) {
  const lines = text.split(/\r?\n/);
  const jobsIndex = lines.findIndex((line) => leadingSpaces(line) === 0 && /^jobs\s*:/.test(line));
  if (jobsIndex === -1) {
    return [];
  }

  const endIndex = topLevelBlockEnd(lines, jobsIndex);
  const jobIndent = directChildIndent(lines, jobsIndex, endIndex, 0);
  if (jobIndent === undefined) {
    return [];
  }

  const jobs = [];
  for (let index = jobsIndex + 1; index <= endIndex; index += 1) {
    const line = lines[index];
    if (line.trim() === "" || line.trim().startsWith("#") || leadingSpaces(line) !== jobIndent) {
      continue;
    }
    if (!/^\s*[A-Za-z0-9_-]+\s*:/.test(line)) {
      continue;
    }

    const jobEnd = indentedBlockEnd(lines, index, endIndex, jobIndent);
    const fieldIndent = directChildIndent(lines, index, jobEnd, jobIndent);
    jobs.push({
      directFieldIndent: fieldIndent,
      endIndex: jobEnd,
      fieldIndent,
      lines,
      startIndex: index,
      startLine: index + 1,
      text: lines.slice(index, jobEnd + 1).join("\n"),
    });
    jobs[jobs.length - 1].steps = workflowStepBlocks(jobs[jobs.length - 1]);
    index = jobEnd;
  }
  return jobs;
}

function workflowStepBlocks(job) {
  if (job.fieldIndent === undefined) {
    return [];
  }

  const steps = [];
  for (let index = job.startIndex + 1; index <= job.endIndex; index += 1) {
    if (leadingSpaces(job.lines[index]) !== job.fieldIndent || yamlKeyName(job.lines[index]) !== "steps") {
      continue;
    }

    const stepsEnd = indentedBlockEnd(job.lines, index, job.endIndex, job.fieldIndent);
    const stepIndent = directChildIndent(job.lines, index, stepsEnd, job.fieldIndent);
    if (stepIndent === undefined) {
      continue;
    }

    for (let cursor = index + 1; cursor <= stepsEnd; cursor += 1) {
      if (leadingSpaces(job.lines[cursor]) !== stepIndent || !/^\s*-\s+/.test(job.lines[cursor])) {
        continue;
      }

      const stepEnd = indentedBlockEnd(job.lines, cursor, stepsEnd, stepIndent);
      steps.push({
        directFieldIndent: listItemKeyIndent(job.lines[cursor]),
        endIndex: stepEnd,
        job,
        lines: job.lines,
        startIndex: cursor,
        startLine: cursor + 1,
        text: job.lines.slice(cursor, stepEnd + 1).join("\n"),
      });
      cursor = stepEnd;
    }
  }

  return steps;
}

function lintPathOnlyCodexWorkflowSecurity(workflow, warnings, errors) {
  if (/sandbox:\s*danger-full-access/i.test(workflow.text)) {
    errors.push(
      issue(
        "error",
        workflow.path,
        findLine(workflow.text, /sandbox:\s*danger-full-access/i),
        "Codex workflow uses `sandbox: danger-full-access`. Use `read-only` for review workflows.",
      ),
    );
  } else if (!/\bsandbox\s*:/i.test(workflow.text)) {
    warnings.push(
      issue(
        "warning",
        workflow.path,
        undefined,
        "Codex review workflow does not set `sandbox:`. Use an explicit sandbox, preferably `read-only` for review workflows.",
      ),
    );
  }

  if (/safety-strategy:\s*unsafe/i.test(workflow.text)) {
    errors.push(
      issue(
        "error",
        workflow.path,
        findLine(workflow.text, /safety-strategy:\s*unsafe/i),
        "Codex workflow uses `safety-strategy: unsafe`. Keep `drop-sudo` or an unprivileged user on hosted runners.",
      ),
    );
  } else if (!/\bsafety-strategy\s*:/i.test(workflow.text)) {
    warnings.push(
      issue(
        "warning",
        workflow.path,
        undefined,
        "Codex review workflow does not set `safety-strategy:`. Keep `drop-sudo` or an unprivileged user on hosted runners.",
      ),
    );
  }
}

function stepUsesAction(step, actionPattern) {
  const uses = directField(step, "uses");
  return Boolean(uses && actionPattern.test(uses.value));
}

function codexStepUsesOpenAiSecret(step) {
  const withBlock = stepMappingBlock(step, "with");
  const apiKey = mappingValue(withBlock, "openai-api-key");
  return Boolean(apiKey && OPENAI_API_KEY_SECRET_PATTERN.test(apiKey.value));
}

function codexStepUntrustedPrompt(step) {
  const withBlock = stepMappingBlock(step, "with");
  const prompt = mappingValue(withBlock, "prompt");
  if (!prompt) {
    return undefined;
  }

  if (UNTRUSTED_EVENT_PATTERN.test(prompt.value)) {
    return prompt;
  }

  const untrustedEnvNames = new Set([
    ...untrustedEnvVariableNames(stepMappingBlock(step.job, "env")),
    ...untrustedEnvVariableNames(stepMappingBlock(step, "env")),
  ]);
  for (const name of untrustedEnvNames) {
    if (promptReferencesEnvName(prompt.value, name)) {
      return prompt;
    }
  }

  return undefined;
}

function untrustedEnvVariableNames(block) {
  return mappingEntries(block)
    .filter((entry) => UNTRUSTED_EVENT_PATTERN.test(entry.value))
    .map((entry) => entry.key);
}

function promptReferencesEnvName(prompt, name) {
  const escaped = escapeRegExp(name);
  return new RegExp(`(?:\\$\\{?${escaped}\\}?\\b|\\benv\\.${escaped}\\b)`).test(prompt);
}

function jobPermissionValue(job, permission) {
  const permissions = directField(job, "permissions");
  if (!permissions) {
    return undefined;
  }
  if (/^['"]?write-all['"]?$/i.test(permissions.value)) {
    return permissions;
  }
  return mappingValue(nestedBlock(job, permissions), permission);
}

function stepMappingBlock(block, key) {
  const field = directField(block, key);
  return field ? nestedBlock(block, field) : undefined;
}

function directField(block, key) {
  if (!block || block.directFieldIndent === undefined) {
    return undefined;
  }

  for (let index = block.startIndex; index <= block.endIndex; index += 1) {
    const parsed = parseYamlKeyValue(block.lines[index]);
    if (!parsed || parsed.keyIndent !== block.directFieldIndent || parsed.key !== key) {
      continue;
    }
    return { ...parsed, line: index + 1, lineIndex: index };
  }
  return undefined;
}

function nestedBlock(block, field) {
  return {
    directFieldIndent: directChildIndent(block.lines, field.lineIndex, block.endIndex, field.keyIndent),
    endIndex: indentedBlockEnd(block.lines, field.lineIndex, block.endIndex, field.keyIndent),
    lines: block.lines,
    startIndex: field.lineIndex + 1,
  };
}

function mappingValue(block, key) {
  return mappingEntries(block).find((entry) => entry.key === key);
}

function mappingEntries(block) {
  if (!block || block.directFieldIndent === undefined) {
    return [];
  }

  const entries = [];
  for (let index = block.startIndex; index <= block.endIndex; index += 1) {
    const parsed = parseYamlKeyValue(block.lines[index]);
    if (!parsed || parsed.keyIndent !== block.directFieldIndent) {
      continue;
    }
    entries.push({ ...parsed, line: index + 1, lineIndex: index, value: yamlScalarValue(block, parsed, index) });
  }
  return entries;
}

function yamlScalarValue(block, parsed, lineIndex) {
  if (!isYamlBlockScalar(parsed.value)) {
    return parsed.value;
  }

  const scalarEnd = indentedBlockEnd(block.lines, lineIndex, block.endIndex, parsed.keyIndent);
  const scalarIndent = directChildIndent(block.lines, lineIndex, scalarEnd, parsed.keyIndent);
  if (scalarIndent === undefined) {
    return "";
  }

  const body = [];
  for (let index = lineIndex + 1; index <= scalarEnd; index += 1) {
    const line = block.lines[index];
    if (line.trim() === "") {
      body.push("");
    } else if (leadingSpaces(line) >= scalarIndent) {
      body.push(line.slice(scalarIndent));
    } else {
      body.push(line.trim());
    }
  }

  return parsed.value.startsWith(">") ? body.join(" ") : body.join("\n");
}

function isYamlBlockScalar(value) {
  return /^[|>][-+]?$/.test(value);
}

function parseYamlKeyValue(line) {
  if (line.trim() === "" || line.trim().startsWith("#")) {
    return undefined;
  }

  const match = line.match(/^(\s*)(-\s*)?([A-Za-z_][A-Za-z0-9_-]*):\s*(.*?)\s*$/);
  if (!match) {
    return undefined;
  }

  const keyIndent = match[1].length + (match[2] ? match[2].length : 0);
  return {
    key: match[3],
    keyIndent,
    value: stripOuterQuotes(stripTrailingYamlComment(match[4].trim())),
  };
}

function yamlKeyName(line) {
  const parsed = parseYamlKeyValue(line);
  return parsed ? parsed.key : undefined;
}

function listItemKeyIndent(line) {
  const match = line.match(/^(\s*)(-\s+)/);
  return match ? match[1].length + match[2].length : leadingSpaces(line);
}

function topLevelBlockEnd(lines, startIndex) {
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (lines[index].trim() !== "" && leadingSpaces(lines[index]) === 0) {
      return index - 1;
    }
  }
  return lines.length - 1;
}

function indentedBlockEnd(lines, startIndex, maxIndex, indent) {
  for (let index = startIndex + 1; index <= maxIndex; index += 1) {
    if (lines[index].trim() !== "" && leadingSpaces(lines[index]) <= indent) {
      return index - 1;
    }
  }
  return maxIndex;
}

function directChildIndent(lines, startIndex, endIndex, parentIndent) {
  for (let index = startIndex + 1; index <= endIndex; index += 1) {
    if (lines[index].trim() !== "" && !lines[index].trim().startsWith("#") && leadingSpaces(lines[index]) > parentIndent) {
      return leadingSpaces(lines[index]);
    }
  }
  return undefined;
}

function stripOuterQuotes(value) {
  if (value.length < 2) {
    return value;
  }
  const first = value[0];
  const last = value[value.length - 1];
  return (first === last && (first === "\"" || first === "'")) ? value.slice(1, -1) : value;
}

function stripTrailingYamlComment(value) {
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
      return value.slice(0, index).trim();
    }
  }
  return value;
}

function leadingSpaces(line) {
  const match = line.match(/^ */);
  return match ? match[0].length : 0;
}

function lintVagueLanguage(relativePath, text, warnings) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (VAGUE_PATTERNS.some((pattern) => pattern.test(line))) {
      warnings.push(
        issue(
          "warning",
          relativePath,
          index + 1,
          "Instruction may be too vague. Prefer concrete commands, files, or pass/fail criteria.",
        ),
      );
    }
  });
}

function lintCommands(project, relativePath, text, errors, warnings) {
  for (const command of extractInlineCommands(text)) {
    const problem = validateCommand(project, command);
    if (!problem) {
      continue;
    }
    const target = problem.severity === "error" ? errors : warnings;
    target.push(issue(problem.severity, relativePath, findLine(text, new RegExp(escapeRegExp(`\`${command}\``))), problem.message));
  }
}

function extractInlineCommands(text) {
  const commands = new Set();
  let match;
  while ((match = COMMAND_PATTERN.exec(text)) !== null) {
    const command = match[1].trim();
    if (looksLikeCommand(command)) {
      commands.add(command);
    }
  }
  return [...commands];
}

function looksLikeCommand(command) {
  return /^(npm|pnpm|yarn|bun|make|cargo|python|pytest|ruff|black|mypy|uv|poetry|pdm|npx)\b/.test(command);
}

function validateCommand(project, command) {
  const parts = command.split(/\s+/);
  const first = parts[0];

  if (["npm", "pnpm", "yarn", "bun"].includes(first)) {
    return validateNodeCommand(project, first, parts, command);
  }

  if (first === "make") {
    const target = parts[1];
    if (target && project.makeTargets.size > 0 && !project.makeTargets.has(target)) {
      return {
        severity: "error",
        message: `Command \`${command}\` refers to missing Make target \`${target}\`.`,
      };
    }
    if (target && project.makeTargets.size === 0 && !fileExists(path.join(project.root, "Makefile"))) {
      return {
        severity: "warning",
        message: `Command \`${command}\` uses make, but no Makefile was detected.`,
      };
    }
  }

  if (first === "cargo" && !project.cargoToml) {
    return {
      severity: "warning",
      message: `Command \`${command}\` uses Cargo, but no Cargo.toml was detected.`,
    };
  }

  if (["pytest", "ruff", "black", "mypy", "uv", "poetry", "pdm"].includes(first) && !project.pyproject) {
    return {
      severity: "warning",
      message: `Command \`${command}\` looks like a Python command, but no pyproject.toml was detected.`,
    };
  }

  if (first === "python" && parts[1] === "-m" && ["pytest", "build"].includes(parts[2]) && !project.pyproject) {
    return {
      severity: "warning",
      message: `Command \`${command}\` looks like a Python project command, but no pyproject.toml was detected.`,
    };
  }

  return undefined;
}

function validateNodeCommand(project, manager, parts, command) {
  if (!project.packageJson) {
    return {
      severity: "warning",
      message: `Command \`${command}\` uses ${manager}, but no package.json was detected.`,
    };
  }

  const scripts = project.packageJson.scripts || {};
  let scriptName;

  if (parts[1] === "run") {
    scriptName = parts[2];
  } else if (manager === "npm" && ["test", "start", "stop", "restart"].includes(parts[1])) {
    scriptName = parts[1];
  } else if (["pnpm", "yarn", "bun"].includes(manager) && parts[1] && !["install", "add", "remove"].includes(parts[1])) {
    scriptName = parts[1];
  }

  if (scriptName && !Object.prototype.hasOwnProperty.call(scripts, scriptName)) {
    return {
      severity: "error",
      message: `Command \`${command}\` refers to missing package.json script \`${scriptName}\`.`,
    };
  }

  return undefined;
}

function issue(severity, file, line, message) {
  return { severity, file, line, message };
}

function findLine(text, pattern) {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => pattern.test(line));
  return index === -1 ? undefined : index + 1;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  extractInlineCommands,
  lintProject,
  validateCommand,
};

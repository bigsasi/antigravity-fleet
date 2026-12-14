import fs from "node:fs";
import path from "node:path";

export const SCHEMA_VERSION = 1;

const ISOLATION_TYPES = new Set(["native", "container", "cloud"]);
const MEMORY_SCOPES = new Set(["isolated", "readonly-shared", "shared", "attached"]);
const PROJECT_PROFILES = new Set(["code-repo", "docs-only", "ignore"]);
export const PROJECT_SOURCES = new Set([
  "antigravity-local",
  "antigravity-host",
  "remote-cloud",
  "github-unregistered",
  "disk-unregistered",
]);
export const SAFE_PROJECT_SETTINGS_KEYS = new Set([
  "autoExecutionPolicy",
  "sandboxMode",
  "fileAccessPolicy",
  "internetAccessPolicy",
  "permissionPreset",
  "artifactReviewMode",
]);
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value) {
  return typeof value === "string";
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value) {
  return value === null || typeof value === "string";
}

function isBoolean(value) {
  return typeof value === "boolean";
}

function isNullableBoolean(value) {
  return value === null || typeof value === "boolean";
}

function isNonNegInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isInstanceId(value) {
  if (typeof value !== "string") {
    return false;
  }
  const parts = value.split("/");
  return parts.length === 2 && parts[0].trim().length > 0 && parts[1].trim().length > 0;
}

function isIsoDateString(value) {
  return typeof value === "string" && ISO_TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function checkStringArray(value, field, errors, { nonEmptyItems = false } = {}) {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of strings`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (nonEmptyItems ? !isNonEmptyString(item) : !isString(item)) {
      errors.push(`${field}[${i}] must be a${nonEmptyItems ? " non-empty" : ""} string`);
    }
  }
}

function checkEnum(value, allowed, field, errors) {
  if (typeof value !== "string" || !allowed.has(value)) {
    errors.push(`${field} must be one of: ${[...allowed].join(", ")}`);
  }
}

function validateIdentity(identity, errors) {
  if (!isPlainObject(identity)) {
    errors.push("identity must be an object");
    return;
  }
  if (!isInstanceId(identity.instanceId)) {
    errors.push('identity.instanceId must be a "<host>/<agent>" string');
  }
  if (!isNonEmptyString(identity.host)) {
    errors.push("identity.host must be a non-empty string");
  }
  if (!isNonEmptyString(identity.agentName)) {
    errors.push("identity.agentName must be a non-empty string");
  }
  if (!isNonEmptyString(identity.profile)) {
    errors.push("identity.profile must be a non-empty string");
  }
  checkEnum(identity.isolationType, ISOLATION_TYPES, "identity.isolationType", errors);
  if (!isNullableString(identity.containerImage)) {
    errors.push("identity.containerImage must be a string or null");
  }
  if (!isNullableString(identity.tailscaleDns)) {
    errors.push("identity.tailscaleDns must be a string or null");
  }
  if (!isString(identity.os)) {
    errors.push("identity.os must be a string");
  }
  if (!isString(identity.arch)) {
    errors.push("identity.arch must be a string");
  }
  if (!isString(identity.nodeVersion)) {
    errors.push("identity.nodeVersion must be a string");
  }
  if (!isString(identity.connectHint)) {
    errors.push("identity.connectHint must be a string");
  }
}

function validateConfig(config, errors) {
  if (!isPlainObject(config)) {
    errors.push("config must be an object");
    return;
  }
  if (!isNullableString(config.appliedSha)) {
    errors.push("config.appliedSha must be a string or null");
  }
  if (!isNullableString(config.targetSha)) {
    errors.push("config.targetSha must be a string or null");
  }
  if (!isNonNegInt(config.behindCount)) {
    errors.push("config.behindCount must be a non-negative integer");
  }
  if (!isBoolean(config.dirty)) {
    errors.push("config.dirty must be a boolean");
  }
  if (!isNullableBoolean(config.hookTestsPassed)) {
    errors.push("config.hookTestsPassed must be a boolean or null");
  }
  if (!isString(config.hooksSummary)) {
    errors.push("config.hooksSummary must be a string");
  }
  if (!isString(config.permissionPreset)) {
    errors.push("config.permissionPreset must be a string");
  }
  checkStringArray(config.plugins, "config.plugins", errors);
  checkStringArray(config.mcpServerNames, "config.mcpServerNames", errors);

  if (!Array.isArray(config.loadedRules)) {
    errors.push("config.loadedRules must be an array");
  } else {
    for (let i = 0; i < config.loadedRules.length; i += 1) {
      const rule = config.loadedRules[i];
      const prefix = `config.loadedRules[${i}]`;
      if (!isPlainObject(rule)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      if (!isNonEmptyString(rule.name)) errors.push(`${prefix}.name must be a non-empty string`);
      if (!isNonEmptyString(rule.trigger)) errors.push(`${prefix}.trigger must be a non-empty string`);
      if (!isNonEmptyString(rule.source)) errors.push(`${prefix}.source must be a non-empty string`);
    }
  }

  if (!Array.isArray(config.loadedSkills)) {
    errors.push("config.loadedSkills must be an array");
  } else {
    for (let i = 0; i < config.loadedSkills.length; i += 1) {
      const skill = config.loadedSkills[i];
      const prefix = `config.loadedSkills[${i}]`;
      if (!isPlainObject(skill)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      if (!isNonEmptyString(skill.name)) errors.push(`${prefix}.name must be a non-empty string`);
      if (!isNonEmptyString(skill.source)) errors.push(`${prefix}.source must be a non-empty string`);
    }
  }

  if (!Array.isArray(config.loadedHooks)) {
    errors.push("config.loadedHooks must be an array");
  } else {
    for (let i = 0; i < config.loadedHooks.length; i += 1) {
      const hook = config.loadedHooks[i];
      const prefix = `config.loadedHooks[${i}]`;
      if (!isPlainObject(hook)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      if (!isNonEmptyString(hook.name)) errors.push(`${prefix}.name must be a non-empty string`);
      if (!isNonEmptyString(hook.event)) errors.push(`${prefix}.event must be a non-empty string`);
    }
  }
}

function validateMemory(memory, errors) {
  if (!isPlainObject(memory)) {
    errors.push("memory must be an object");
    return;
  }
  checkEnum(memory.scope, MEMORY_SCOPES, "memory.scope", errors);
  if (!isString(memory.detail)) {
    errors.push("memory.detail must be a string");
  }
  if (!isNullableString(memory.repoSha)) {
    errors.push("memory.repoSha must be a string or null");
  }
  if (!isNonNegInt(memory.behindCount)) {
    errors.push("memory.behindCount must be a non-negative integer");
  }
  if (!isBoolean(memory.dirty)) {
    errors.push("memory.dirty must be a boolean");
  }
  if (!isNonNegInt(memory.fileCount)) {
    errors.push("memory.fileCount must be a non-negative integer");
  }
}

function validateProjects(projects, errors) {
  if (!Array.isArray(projects)) {
    errors.push("projects must be an array");
    return;
  }
  for (let i = 0; i < projects.length; i += 1) {
    const project = projects[i];
    const prefix = `projects[${i}]`;
    if (!isPlainObject(project)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    if (!isNonEmptyString(project.name)) errors.push(`${prefix}.name must be a non-empty string`);
    if (!isString(project.repo)) errors.push(`${prefix}.repo must be a string`);
    if (!isString(project.localPath)) errors.push(`${prefix}.localPath must be a string`);
    if (!isNullableString(project.branch)) errors.push(`${prefix}.branch must be a string or null`);
    if (!isBoolean(project.dirty)) errors.push(`${prefix}.dirty must be a boolean`);
    checkEnum(project.profile, PROJECT_PROFILES, `${prefix}.profile`, errors);
    if (!isString(project.stack)) errors.push(`${prefix}.stack must be a string`);
    if (!isBoolean(project.hasAgentsMd)) errors.push(`${prefix}.hasAgentsMd must be a boolean`);
    checkStringArray(project.rulesFiles, `${prefix}.rulesFiles`, errors);
    checkStringArray(project.skillsFiles, `${prefix}.skillsFiles`, errors);
    if (!isBoolean(project.hasEnvJson)) errors.push(`${prefix}.hasEnvJson must be a boolean`);
    if (!isBoolean(project.hasSkipVerify)) errors.push(`${prefix}.hasSkipVerify must be a boolean`);
    checkStringArray(project.detectedLinters, `${prefix}.detectedLinters`, errors);

    if ("permissionGrants" in project) {
      errors.push(`${prefix}.permissionGrants is forbidden and must never be emitted`);
    }
    if (project.projectId !== undefined && !isNullableString(project.projectId)) {
      errors.push(`${prefix}.projectId must be a string or null`);
    }
    if (project.source !== undefined) {
      checkEnum(project.source, PROJECT_SOURCES, `${prefix}.source`, errors);
    }
    if (project.folders !== undefined) {
      checkStringArray(project.folders, `${prefix}.folders`, errors);
    }
    if (project.projectSettings !== undefined && project.projectSettings !== null) {
      if (!isPlainObject(project.projectSettings)) {
        errors.push(`${prefix}.projectSettings must be an object or null`);
      } else {
        for (const [key, val] of Object.entries(project.projectSettings)) {
          if (!SAFE_PROJECT_SETTINGS_KEYS.has(key)) {
            errors.push(`${prefix}.projectSettings contains disallowed key "${key}"`);
            continue;
          }
          const isSafePrimitive =
            val === null ||
            typeof val === "string" ||
            typeof val === "boolean" ||
            typeof val === "number";
          if (!isSafePrimitive) {
            errors.push(`${prefix}.projectSettings.${key} must be a primitive value or null`);
          }
        }
      }
    }
  }
}

/**
 * Validate an agent instance telemetry snapshot.
 * @param {unknown} obj
 * @returns {{ ok: boolean, errors: string[], value?: object }}
 */
export function validateSnapshot(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return { ok: false, errors: ["snapshot must be a plain object"] };
  }
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal ${SCHEMA_VERSION}`);
  }
  if (!isIsoDateString(obj.reportedAt)) {
    errors.push("reportedAt must be a valid ISO-8601 timestamp string");
  }
  validateIdentity(obj.identity, errors);
  validateConfig(obj.config, errors);
  validateMemory(obj.memory, errors);
  validateProjects(obj.projects, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, errors: [], value: structuredClone(obj) };
}

/**
 * Validate an instance profile definition (profiles/<name>/profile.json).
 * @param {unknown} obj
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateProfile(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return { ok: false, errors: ["profile must be a plain object"] };
  }
  if (!isNonEmptyString(obj.name)) {
    errors.push("name must be a non-empty string");
  }
  if (!isString(obj.description)) {
    errors.push("description must be a string");
  }
  checkEnum(obj.memoryScope, MEMORY_SCOPES, "memoryScope", errors);
  if (!isNullableString(obj.expectedPermission)) {
    errors.push("expectedPermission must be a string or null");
  }
  if (obj.allowedPlugins !== null) {
    checkStringArray(obj.allowedPlugins, "allowedPlugins", errors);
  }
  checkStringArray(obj.forbiddenPlugins, "forbiddenPlugins", errors);
  checkStringArray(obj.extraRules, "extraRules", errors);
  checkStringArray(obj.extraSkills, "extraSkills", errors);
  checkStringArray(obj.excludedSkills, "excludedSkills", errors);

  return { ok: errors.length === 0, errors };
}

/**
 * Validate fleet.json declaration.
 * @param {unknown} obj
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateFleet(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return { ok: false, errors: ["fleet config must be a plain object"] };
  }
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal ${SCHEMA_VERSION}`);
  }

  if (!isPlainObject(obj.repos)) {
    errors.push("repos must be an object");
  } else {
    if (!isNonEmptyString(obj.repos.config)) errors.push("repos.config must be a non-empty string");
    if (!isNonEmptyString(obj.repos.memory)) errors.push("repos.memory must be a non-empty string");
    if (obj.repos.engine !== undefined && !isNonEmptyString(obj.repos.engine)) {
      errors.push("repos.engine must be a non-empty string");
    }
  }

  if (!isPlainObject(obj.hub)) {
    errors.push("hub must be an object");
  } else {
    if (!isNonEmptyString(obj.hub.serviceName)) {
      errors.push("hub.serviceName must be a non-empty string");
    }
    if (!Number.isInteger(obj.hub.port) || obj.hub.port < 1 || obj.hub.port > 65535) {
      errors.push("hub.port must be an integer between 1 and 65535");
    }
    checkStringArray(obj.hub.fallbackUrls, "hub.fallbackUrls", errors);
  }

  checkStringArray(obj.projectRoots, "projectRoots", errors, { nonEmptyItems: true });

  if (!isPlainObject(obj.projectProfiles)) {
    errors.push("projectProfiles must be an object");
  } else {
    for (const [projectName, profile] of Object.entries(obj.projectProfiles)) {
      checkEnum(profile, PROJECT_PROFILES, `projectProfiles.${projectName}`, errors);
    }
  }

  if (obj.remoteProjects !== undefined) {
    if (!Array.isArray(obj.remoteProjects)) {
      errors.push("remoteProjects must be an array");
    } else {
      for (let i = 0; i < obj.remoteProjects.length; i += 1) {
        const rp = obj.remoteProjects[i];
        const prefix = `remoteProjects[${i}]`;
        if (!isPlainObject(rp)) {
          errors.push(`${prefix} must be an object`);
          continue;
        }
        if (!isNonEmptyString(rp.name)) {
          errors.push(`${prefix}.name must be a non-empty string`);
        }
        if (rp.repos !== undefined) {
          checkStringArray(rp.repos, `${prefix}.repos`, errors, { nonEmptyItems: true });
        }
        if (rp.driveResources !== undefined) {
          checkStringArray(rp.driveResources, `${prefix}.driveResources`, errors, { nonEmptyItems: true });
        }
        if (rp.profile !== undefined) {
          checkEnum(rp.profile, PROJECT_PROFILES, `${prefix}.profile`, errors);
        }
        if (rp.notes !== undefined && !isString(rp.notes)) {
          errors.push(`${prefix}.notes must be a string`);
        }
      }
    }
  }

  if (!isPlainObject(obj.instances)) {
    errors.push("instances must be an object");
  } else {
    for (const [instanceId, spec] of Object.entries(obj.instances)) {
      if (!isInstanceId(instanceId)) {
        errors.push(`instances key "${instanceId}" must be "<host>/<agent>"`);
      }
      if (!isPlainObject(spec)) {
        errors.push(`instances["${instanceId}"] must be an object`);
        continue;
      }
      if (!isNonEmptyString(spec.host)) {
        errors.push(`instances["${instanceId}"].host must be a non-empty string`);
      }
      if (!isNonEmptyString(spec.profile)) {
        errors.push(`instances["${instanceId}"].profile must be a non-empty string`);
      }
      checkEnum(spec.isolationType, ISOLATION_TYPES, `instances["${instanceId}"].isolationType`, errors);
    }
  }

  return { ok: errors.length === 0, errors };
}

function parseSimpleFrontmatter(content) {
  const normalized = content.replace(/^\uFEFF/, "");
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return {};
  }
  const fields = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) {
      continue;
    }
    const key = line.slice(0, colonIndex).trim();
    let value = line.slice(colonIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      fields[key] = value;
    }
  }
  return fields;
}

/**
 * Load and validate all profiles from <configRoot>/profiles/<name>/profile.json.
 * @param {string} configRoot
 * @returns {Record<string, object>}
 */
export function loadProfiles(configRoot) {
  if (!isNonEmptyString(configRoot)) {
    throw new TypeError("configRoot must be a non-empty path string");
  }
  const profilesDir = path.join(configRoot, "profiles");
  if (!fs.existsSync(profilesDir)) {
    return {};
  }

  const entries = fs.readdirSync(profilesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const profiles = {};
  for (const entry of entries) {
    const profilePath = path.join(profilesDir, entry.name, "profile.json");
    if (!fs.existsSync(profilePath)) {
      continue;
    }
    const raw = fs.readFileSync(profilePath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in ${profilePath}: ${err.message}`);
    }
    const validation = validateProfile(parsed);
    if (!validation.ok) {
      throw new Error(`Invalid profile in ${profilePath}: ${validation.errors.join("; ")}`);
    }
    profiles[parsed.name] = parsed;
  }

  return profiles;
}

/**
 * Load base rules, skills, and hooks inventory from <configRoot>/base/.
 * @param {string} configRoot
 * @returns {{ rules: Array<{name: string, trigger: string, source: "base"}>, skills: Array<{name: string, source: "base"}>, hooks: Array<{name: string, event: string}> }}
 */
export function loadBaseInventory(configRoot) {
  if (!isNonEmptyString(configRoot)) {
    throw new TypeError("configRoot must be a non-empty path string");
  }

  const rules = [];
  const rulesDir = path.join(configRoot, "base", "rules");
  if (fs.existsSync(rulesDir)) {
    const ruleFiles = fs.readdirSync(rulesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const file of ruleFiles) {
      const filePath = path.join(rulesDir, file.name);
      const content = fs.readFileSync(filePath, "utf8");
      const frontmatter = parseSimpleFrontmatter(content);
      const fallbackName = file.name.slice(0, -3);
      rules.push({
        name: isNonEmptyString(frontmatter.name) ? frontmatter.name : fallbackName,
        trigger: isNonEmptyString(frontmatter.trigger) ? frontmatter.trigger : "always_on",
        source: "base"
      });
    }
  }

  const skills = [];
  const skillsDir = path.join(configRoot, "base", "skills");
  if (fs.existsSync(skillsDir)) {
    const skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const dir of skillEntries) {
      const skillFile = path.join(skillsDir, dir.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) {
        continue;
      }
      const content = fs.readFileSync(skillFile, "utf8");
      const frontmatter = parseSimpleFrontmatter(content);
      skills.push({
        name: isNonEmptyString(frontmatter.name) ? frontmatter.name : dir.name,
        source: "base"
      });
    }
  }

  const hooks = [];
  const hooksFile = path.join(configRoot, "base", "hooks.json");
  if (fs.existsSync(hooksFile)) {
    const raw = fs.readFileSync(hooksFile, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in ${hooksFile}: ${err.message}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid hooks.json in ${hooksFile}: root must be a JSON object`);
    }
    for (const hookName of Object.keys(parsed).sort((a, b) => a.localeCompare(b))) {
      const spec = parsed[hookName];
      if (!isPlainObject(spec) || spec.enabled === false) {
        continue;
      }
      for (const event of Object.keys(spec).sort((a, b) => a.localeCompare(b))) {
        if (event === "enabled") {
          continue;
        }
        const handlers = spec[event];
        if (Array.isArray(handlers) && handlers.length > 0) {
          hooks.push({ name: hookName, event });
        }
      }
    }
  }

  return { rules, skills, hooks };
}

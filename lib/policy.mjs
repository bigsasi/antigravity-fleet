function computeStatus(violations) {
  if (violations.some((v) => v.severity === "err")) {
    return "err";
  }
  if (violations.some((v) => v.severity === "warn")) {
    return "warn";
  }
  return "ok";
}

function buildFixCommand(snapshot, profile, violations) {
  if (violations.length === 0) {
    return null;
  }

  const instanceId = snapshot?.identity?.instanceId || "unknown/default";
  const profileName = profile?.name || snapshot?.identity?.profile || "personal";
  const fields = new Set(violations.map((v) => v.field));
  const steps = [];

  const needsConfigSync =
    fields.has("config.behindCount") ||
    fields.has("config.appliedSha") ||
    fields.has("config.dirty") ||
    fields.has("config.hookTestsPassed");

  if (needsConfigSync) {
    steps.push(
      `git -C ~/.antigravity-src/antigravity-config pull --ff-only && node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs --config-root ~/.antigravity-src/antigravity-config --profile ${profileName} --instance ${instanceId} --push`
    );
  }

  const needsMemorySync =
    fields.has("memory.behindCount") ||
    fields.has("memory.repoSha") ||
    fields.has("memory.dirty");

  if (needsMemorySync) {
    steps.push("git -C ~/memory pull --ff-only");
  }

  const needsLocalFix =
    fields.has("config.permissionPreset") ||
    fields.has("config.plugins") ||
    fields.has("memory.scope") ||
    fields.has("identity.profile");

  if (needsLocalFix && !needsConfigSync) {
    steps.push(
      `node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs --config-root ~/.antigravity-src/antigravity-config --profile ${profileName} --instance ${instanceId} --push`
    );
  } else if (needsMemorySync && !needsConfigSync) {
    steps.push(
      "node ~/.antigravity-src/antigravity-fleet/scripts/audit.mjs --config-root ~/.antigravity-src/antigravity-config --push"
    );
  }

  return steps.length > 0 ? steps.join(" && ") : null;
}

/**
 * Evaluate a reported instance snapshot against its declared profile and target repo SHAs.
 * @param {{ snapshot: object, profile?: object|null, targetConfigSha?: string|null, targetMemorySha?: string|null }} params
 * @returns {{ status: "ok"|"warn"|"err", violations: Array<{layer: "base"|"profile"|"memory"|"local", field: string, expected: unknown, actual: unknown, severity: "warn"|"err"}>, fixCmd: string|null }}
 */
export function evaluateInstance({
  snapshot,
  profile = null,
  targetConfigSha = null,
  targetMemorySha = null
} = {}) {
  const violations = [];

  if (!snapshot || typeof snapshot !== "object") {
    return {
      status: "err",
      violations: [
        {
          layer: "base",
          field: "snapshot",
          expected: "valid snapshot object",
          actual: snapshot ?? null,
          severity: "err"
        }
      ],
      fixCmd: null
    };
  }

  const config = snapshot.config ?? {};
  const memory = snapshot.memory ?? {};

  // Base config checks
  if (typeof config.behindCount === "number" && config.behindCount > 0) {
    violations.push({
      layer: "base",
      field: "config.behindCount",
      expected: 0,
      actual: config.behindCount,
      severity: "warn"
    });
  }

  if (
    typeof targetConfigSha === "string" &&
    targetConfigSha.length > 0 &&
    config.appliedSha !== targetConfigSha
  ) {
    violations.push({
      layer: "base",
      field: "config.appliedSha",
      expected: targetConfigSha,
      actual: config.appliedSha ?? null,
      severity: "warn"
    });
  }

  if (config.dirty === true) {
    violations.push({
      layer: "base",
      field: "config.dirty",
      expected: false,
      actual: true,
      severity: "warn"
    });
  }

  if (config.hookTestsPassed === false) {
    violations.push({
      layer: "base",
      field: "config.hookTestsPassed",
      expected: true,
      actual: false,
      severity: "err"
    });
  }

  // Profile & boundary checks
  if (!profile) {
    violations.push({
      layer: "profile",
      field: "identity.profile",
      expected: "declared profile",
      actual: snapshot.identity?.profile ?? null,
      severity: "err"
    });
  } else {
    if (profile.memoryScope && memory.scope !== profile.memoryScope) {
      violations.push({
        layer: "memory",
        field: "memory.scope",
        expected: profile.memoryScope,
        actual: memory.scope ?? null,
        severity: "err"
      });
    }

    if (
      profile.expectedPermission !== null &&
      profile.expectedPermission !== undefined &&
      config.permissionPreset !== profile.expectedPermission
    ) {
      violations.push({
        layer: "local",
        field: "config.permissionPreset",
        expected: profile.expectedPermission,
        actual: config.permissionPreset ?? null,
        severity: "err"
      });
    }

    const installedPlugins = Array.isArray(config.plugins) ? config.plugins : [];
    const forbiddenSet = new Set(
      (Array.isArray(profile.forbiddenPlugins) ? profile.forbiddenPlugins : []).map((p) =>
        p.toLowerCase()
      )
    );
    const allowedSet = Array.isArray(profile.allowedPlugins)
      ? new Set(profile.allowedPlugins.map((p) => p.toLowerCase()))
      : null;

    for (const plugin of installedPlugins) {
      if (typeof plugin !== "string") continue;
      const lowered = plugin.toLowerCase();
      if (forbiddenSet.has(lowered)) {
        violations.push({
          layer: "local",
          field: "config.plugins",
          expected: `forbidden plugin absent (${plugin})`,
          actual: plugin,
          severity: "err"
        });
      } else if (allowedSet && !allowedSet.has(lowered)) {
        violations.push({
          layer: "local",
          field: "config.plugins",
          expected: `plugin in allowedPlugins`,
          actual: plugin,
          severity: "err"
        });
      }
    }
  }

  // Memory freshness checks (only when shared)
  if (memory.scope === "shared") {
    if (typeof memory.behindCount === "number" && memory.behindCount > 0) {
      violations.push({
        layer: "memory",
        field: "memory.behindCount",
        expected: 0,
        actual: memory.behindCount,
        severity: "warn"
      });
    }

    if (
      typeof targetMemorySha === "string" &&
      targetMemorySha.length > 0 &&
      memory.repoSha !== targetMemorySha
    ) {
      violations.push({
        layer: "memory",
        field: "memory.repoSha",
        expected: targetMemorySha,
        actual: memory.repoSha ?? null,
        severity: "warn"
      });
    }

    if (memory.dirty === true) {
      violations.push({
        layer: "memory",
        field: "memory.dirty",
        expected: false,
        actual: true,
        severity: "warn"
      });
    }
  }

  return {
    status: computeStatus(violations),
    violations,
    fixCmd: buildFixCommand(snapshot, profile, violations)
  };
}

/**
 * Evaluate project compliance and mounted instance health.
 * @param {{ project: object, mountedInstances?: Array<object> }} params
 * @returns {{ status: "ok"|"warn"|"err", issues: string[] }}
 */
export function evaluateProject({ project, mountedInstances = [] } = {}) {
  if (!project || typeof project !== "object") {
    return { status: "err", issues: ["Invalid project object"] };
  }

  if (project.profile === "docs-only" || project.profile === "ignore") {
    return { status: "ok", issues: [] };
  }

  const issues = [];
  let hasErr = false;

  if (!project.hasAgentsMd) {
    issues.push("Missing AGENTS.md at project root");
  }
  if (!project.hasEnvJson) {
    issues.push("Missing .agents/environment.json");
  }

  for (const instance of Array.isArray(mountedInstances) ? mountedInstances : []) {
    const instStatus = instance?.status ?? instance?.evaluation?.status;
    if (instStatus === "err") {
      hasErr = true;
      const instId =
        instance?.instanceId ??
        instance?.snapshot?.identity?.instanceId ??
        "unknown";
      issues.push(`Mounted instance ${instId} has policy errors`);
    }
  }

  const status = hasErr ? "err" : issues.length > 0 ? "warn" : "ok";
  return { status, issues };
}

/**
 * Evaluate Remote Agents manual sync parity against target config SHA and base skills.
 * @param {{ remoteSync: object|null, targetConfigSha?: string|null, baseSkills?: Array<string|{name: string}> }} params
 * @returns {{ status: "ok"|"warn", violations: Array<{layer: string, field: string, expected: unknown, actual: unknown, severity: "warn"}> }}
 */
export function evaluateRemoteParity({
  remoteSync,
  targetConfigSha = null,
  baseSkills = []
} = {}) {
  const violations = [];

  if (!remoteSync || typeof remoteSync !== "object") {
    violations.push({
      layer: "base",
      field: "remoteSync",
      expected: "configured remote-sync.json",
      actual: null,
      severity: "warn"
    });
    return { status: "warn", violations };
  }

  const syncedSha =
    typeof remoteSync.syncedConfigSha === "string" && remoteSync.syncedConfigSha.length > 0
      ? remoteSync.syncedConfigSha
      : null;

  if (typeof targetConfigSha === "string" && targetConfigSha.length > 0) {
    if (syncedSha !== targetConfigSha) {
      violations.push({
        layer: "base",
        field: "remoteSync.syncedConfigSha",
        expected: targetConfigSha,
        actual: syncedSha,
        severity: "warn"
      });
    }
  } else if (!syncedSha) {
    violations.push({
      layer: "base",
      field: "remoteSync.syncedConfigSha",
      expected: "synced config SHA",
      actual: null,
      severity: "warn"
    });
  }

  const syncedSkills = new Set(
    Array.isArray(remoteSync.syncedSkills)
      ? remoteSync.syncedSkills.filter((s) => typeof s === "string")
      : []
  );

  for (const skill of Array.isArray(baseSkills) ? baseSkills : []) {
    const skillName = typeof skill === "string" ? skill : skill?.name;
    if (typeof skillName === "string" && skillName.length > 0 && !syncedSkills.has(skillName)) {
      violations.push({
        layer: "base",
        field: "remoteSync.syncedSkills",
        expected: skillName,
        actual: null,
        severity: "warn"
      });
    }
  }

  return {
    status: violations.length > 0 ? "warn" : "ok",
    violations
  };
}

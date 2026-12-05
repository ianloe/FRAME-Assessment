import type { FastifyInstance } from 'fastify';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { z } from 'zod';
import { eq, desc, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decryptTotpSecret, encryptTotpSecret } from '../services/crypto.js';
import { getSetting, setSetting } from '../services/settings.js';
import { isEntityInScope } from '../services/scope.js';
import { writeAuditLog } from '../services/audit.js';
import { assertPermission, requireFullAuth, requireStepUp } from '../middleware/auth.js';

export const LlmProviderSchema = z.enum([
  'openrouter',
  'gemini',
  'openai',
  'anthropic',
  'agnes-ai',
  'deepseek',
  'custom'
]);

export type LlmProvider = z.infer<typeof LlmProviderSchema>;

export interface StoredAiInsightsConfig {
  enabled: boolean;
  allowUserOverride: boolean;
  approvedCustomHosts?: string[];
  provider: LlmProvider;
  model: string;
  baseUrl: string;
  encryptedApiKey: string;
  keyVersion: string;
  keyHint: string;
}

export const DEFAULT_AI_INSIGHTS_CONFIG: StoredAiInsightsConfig = {
  enabled: false,
  allowUserOverride: false,
  approvedCustomHosts: [],
  provider: 'openrouter',
  model: 'openai/gpt-4o-mini',
  baseUrl: '',
  encryptedApiKey: '',
  keyVersion: 'v1',
  keyHint: ''
};

const APPROVED_PROVIDER_HOSTS = new Set([
  'openrouter.ai',
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.agnes-ai.com',
  'api.deepseek.com'
]);

const MAX_LLM_RESPONSE_BYTES = 2 * 1024 * 1024;
const LLM_REQUEST_TIMEOUT_MS = 20_000;

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function isDisallowedIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip);
  const inCidr = (base: string, bits: number) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (num & mask) === (ipv4ToInt(base) & mask);
  };
  return (
    inCidr('0.0.0.0', 8) ||
    inCidr('10.0.0.0', 8) ||
    inCidr('100.64.0.0', 10) ||
    inCidr('127.0.0.0', 8) ||
    inCidr('169.254.0.0', 16) ||
    inCidr('172.16.0.0', 12) ||
    inCidr('192.0.0.0', 24) ||
    inCidr('192.0.2.0', 24) ||
    inCidr('192.168.0.0', 16) ||
    inCidr('198.18.0.0', 15) ||
    inCidr('198.51.100.0', 24) ||
    inCidr('203.0.113.0', 24) ||
    inCidr('224.0.0.0', 4) ||
    inCidr('240.0.0.0', 4)
  );
}

export function isDisallowedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().split('%')[0];
  if (net.isIPv4(ip)) {
    return isDisallowedIpv4(ip);
  }
  if (!net.isIPv6(ip)) {
    return true;
  }
  if (ip === '::' || ip === '::1') {
    return true;
  }
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) {
      return isDisallowedIpv4(mapped);
    }
  }
  const firstHextet = parseInt(ip.split(':')[0] || '0', 16);
  if ((firstHextet & 0xfe00) === 0xfc00) return true;
  if ((firstHextet & 0xffc0) === 0xfe80) return true;
  if ((firstHextet & 0xff00) === 0xff00) return true;
  return false;
}

function getApprovedHostSet(globalCfg: StoredAiInsightsConfig): Set<string> {
  const set = new Set(APPROVED_PROVIDER_HOSTS);
  for (const h of globalCfg.approvedCustomHosts ?? []) {
    const clean = h.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

async function validateOutboundUrl(
  rawUrl: string,
  approvedHosts: Set<string>,
  requireApproval = true
): Promise<string> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('Base URL must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in Base URL are not permitted');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Local or internal hostnames are not permitted');
  }
  if (net.isIP(host)) {
    throw new Error('Direct IP addresses are not permitted in Base URL');
  }
  if (requireApproval && !approvedHosts.has(host)) {
    throw new Error('Host is not in the administrator-approved LLM provider list');
  }

  const resolved = await dns.promises.lookup(host, { all: true });
  if (resolved.length === 0) {
    throw new Error('Unable to resolve LLM provider hostname');
  }
  for (const entry of resolved) {
    if (isDisallowedIp(entry.address)) {
      throw new Error('LLM provider hostname resolved to a disallowed IP address');
    }
  }
  return host;
}

async function postHttpsJson(
  urlStr: string,
  headers: Record<string, string>,
  body: string,
  approvedHosts: Set<string>
): Promise<unknown> {
  await validateOutboundUrl(urlStr, approvedHosts, true);
  const url = new URL(urlStr);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: LLM_REQUEST_TIMEOUT_MS,
        lookup: (hostname, options, callback) => {
          dns.lookup(hostname, options, (err, address, family) => {
            if (err) return callback(err, address, family);
            const addresses = Array.isArray(address) ? address : [{ address, family }];
            for (const item of addresses) {
              if (isDisallowedIp(item.address)) {
                return callback(
                  new Error('Blocked connection to disallowed IP address'),
                  address,
                  family
                );
              }
            }
            return callback(null, address as never, family);
          });
        }
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return reject(new Error('Redirects are not permitted for LLM requests'));
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_LLM_RESPONSE_BYTES) {
            res.destroy();
            return reject(new Error('LLM provider response exceeded size limit'));
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (status < 200 || status >= 300) {
            return reject(new Error(`LLM provider returned HTTP ${status}`));
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(parsed);
          } catch {
            reject(new Error('LLM provider returned invalid JSON'));
          }
        });
        res.on('error', (err) => reject(err));
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('LLM provider request timed out'));
    });
    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}

const DEFAULT_BASE_URLS: Record<LlmProvider, string> = {
  openrouter: 'https://openrouter.ai/api/v1',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  'agnes-ai': 'https://api.agnes-ai.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
  custom: ''
};

async function callLlm(params: {
  provider: LlmProvider;
  model: string;
  baseUrl: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  approvedHosts: Set<string>;
}): Promise<string> {
  const effectiveBase = (params.baseUrl || DEFAULT_BASE_URLS[params.provider]).replace(/\/+$/, '');
  if (!effectiveBase) {
    throw new Error('A Base URL is required for custom LLM providers.');
  }

  if (params.provider === 'gemini') {
    const endpoint = `${effectiveBase}/models/${encodeURIComponent(params.model)}:generateContent?key=${encodeURIComponent(params.apiKey)}`;
    const json = (await postHttpsJson(
      endpoint,
      { 'Content-Type': 'application/json' },
      JSON.stringify({
        systemInstruction: { parts: [{ text: params.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: params.userPrompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 1800 }
      }),
      params.approvedHosts
    )) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return json.candidates?.[0]?.content?.parts?.[0]?.text ?? 'No insight returned.';
  }

  if (params.provider === 'anthropic') {
    const endpoint = `${effectiveBase}/messages`;
    const json = (await postHttpsJson(
      endpoint,
      {
        'Content-Type': 'application/json',
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01'
      },
      JSON.stringify({
        model: params.model,
        max_tokens: 1800,
        system: params.systemPrompt,
        messages: [{ role: 'user', content: params.userPrompt }]
      }),
      params.approvedHosts
    )) as {
      content?: Array<{ type: string; text?: string }>;
    };
    return json.content?.find((c) => c.type === 'text')?.text ?? 'No insight returned.';
  }

  // OpenAI-compatible (openrouter, openai, deepseek, agnes-ai, custom)
  const endpoint = effectiveBase.endsWith('/chat/completions')
    ? effectiveBase
    : `${effectiveBase}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.apiKey}`
  };
  if (params.provider === 'openrouter') {
    headers['X-Title'] = 'FRAME Assessment Platform';
  }

  const json = (await postHttpsJson(
    endpoint,
    headers,
    JSON.stringify({
      model: params.model,
      temperature: 0.3,
      max_tokens: 1800,
      messages: [
        { role: 'system', content: params.systemPrompt },
        { role: 'user', content: params.userPrompt }
      ]
    }),
    params.approvedHosts
  )) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return json.choices?.[0]?.message?.content ?? 'No insight returned.';
}

function sanitizeForClient(cfg: StoredAiInsightsConfig) {
  return {
    enabled: cfg.enabled,
    allowUserOverride: cfg.allowUserOverride,
    approvedCustomHosts: cfg.approvedCustomHosts ?? [],
    provider: cfg.provider,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    hasApiKey: Boolean(cfg.encryptedApiKey),
    keyHint: cfg.keyHint
  };
}

export async function aiInsightsRoutes(app: FastifyInstance) {
  // Admin: get global AI Insights config
  app.get('/api/admin/ai-insights', { preHandler: requireFullAuth }, async (request, reply) => {
    if (!assertPermission(request, reply, 'security_policy:manage')) return;
    const cfg = await getSetting<StoredAiInsightsConfig>(
      'ai_insights_config',
      DEFAULT_AI_INSIGHTS_CONFIG
    );
    return sanitizeForClient(cfg);
  });

  // Admin: update global AI Insights config
  app.put('/api/admin/ai-insights', { preHandler: requireStepUp }, async (request, reply) => {
    if (!assertPermission(request, reply, 'security_policy:manage')) return;
    const body = z
      .object({
        enabled: z.boolean(),
        allowUserOverride: z.boolean().default(false),
        approvedCustomHosts: z.array(z.string().trim().toLowerCase().min(1).max(253)).max(20).optional(),
        provider: LlmProviderSchema,
        model: z.string().trim().min(1).max(160),
        baseUrl: z.string().trim().max(500).default(''),
        apiKey: z.string().trim().max(500).optional()
      })
      .parse(request.body);

    const existing = await getSetting<StoredAiInsightsConfig>(
      'ai_insights_config',
      DEFAULT_AI_INSIGHTS_CONFIG
    );

    const approvedCustomHosts = new Set(
      (body.approvedCustomHosts ?? existing.approvedCustomHosts ?? []).map((h) => h.toLowerCase())
    );
    if (body.baseUrl) {
      try {
        const host = await validateOutboundUrl(body.baseUrl, approvedCustomHosts, false);
        if (!APPROVED_PROVIDER_HOSTS.has(host)) {
          approvedCustomHosts.add(host);
        }
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }

    let encryptedApiKey = existing.encryptedApiKey;
    let keyVersion = existing.keyVersion;
    let keyHint = existing.keyHint;

    if (body.apiKey && body.apiKey.length > 0) {
      const enc = encryptTotpSecret(body.apiKey);
      encryptedApiKey = enc.encryptedSecret;
      keyVersion = enc.keyVersion;
      keyHint = body.apiKey.length >= 8 ? `...${body.apiKey.slice(-4)}` : 'configured';
    }

    const next: StoredAiInsightsConfig = {
      enabled: body.enabled,
      allowUserOverride: body.allowUserOverride,
      approvedCustomHosts: Array.from(approvedCustomHosts),
      provider: body.provider,
      model: body.model,
      baseUrl: body.baseUrl,
      encryptedApiKey,
      keyVersion,
      keyHint
    };

    await setSetting('ai_insights_config', next, request.auth!.userId);
    await writeAuditLog({
      actorId: request.auth!.userId,
      actorRole: request.auth!.role,
      action: 'ai_insights.config_update',
      entityType: 'settings',
      entityId: 'ai_insights_config',
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'] ?? '',
      afterJson: {
        enabled: next.enabled,
        allowUserOverride: next.allowUserOverride,
        provider: next.provider,
        model: next.model
      }
    });

    return sanitizeForClient(next);
  });

  // User: view effective AI Insights availability & own override
  app.get('/api/ai-insights/config', { preHandler: requireFullAuth }, async (request) => {
    const auth = request.auth!;
    const globalCfg = await getSetting<StoredAiInsightsConfig>(
      'ai_insights_config',
      DEFAULT_AI_INSIGHTS_CONFIG
    );
    const userKey = `ai_insights_user:${auth.userId}`;
    const userCfg = await getSetting<StoredAiInsightsConfig>(userKey, DEFAULT_AI_INSIGHTS_CONFIG);

    return {
      globalEnabled: globalCfg.enabled,
      allowUserOverride: globalCfg.allowUserOverride,
      globalProvider: globalCfg.provider,
      globalModel: globalCfg.model,
      globalHasApiKey: Boolean(globalCfg.encryptedApiKey),
      userConfig: sanitizeForClient(userCfg)
    };
  });

  // User: save personal LLM override (when allowUserOverride is enabled or user is admin)
  app.put('/api/ai-insights/user-config', { preHandler: requireFullAuth }, async (request, reply) => {
    const auth = request.auth!;
    const globalCfg = await getSetting<StoredAiInsightsConfig>(
      'ai_insights_config',
      DEFAULT_AI_INSIGHTS_CONFIG
    );
    if (!globalCfg.allowUserOverride && auth.role !== 'admin') {
      return reply
        .code(403)
        .send({ error: 'Personal LLM configuration is disabled by Administrator policy.' });
    }

    const body = z
      .object({
        enabled: z.boolean(),
        provider: LlmProviderSchema,
        model: z.string().trim().min(1).max(160),
        baseUrl: z.string().trim().max(500).default(''),
        apiKey: z.string().trim().max(500).optional()
      })
      .parse(request.body);

    if (body.baseUrl) {
      try {
        await validateOutboundUrl(body.baseUrl, getApprovedHostSet(globalCfg), true);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    } else if (body.provider === 'custom') {
      return reply.code(400).send({ error: 'A Base URL is required for custom LLM providers' });
    }

    const userKey = `ai_insights_user:${auth.userId}`;
    const existing = await getSetting<StoredAiInsightsConfig>(userKey, DEFAULT_AI_INSIGHTS_CONFIG);

    let encryptedApiKey = existing.encryptedApiKey;
    let keyVersion = existing.keyVersion;
    let keyHint = existing.keyHint;

    if (body.apiKey && body.apiKey.length > 0) {
      const enc = encryptTotpSecret(body.apiKey);
      encryptedApiKey = enc.encryptedSecret;
      keyVersion = enc.keyVersion;
      keyHint = body.apiKey.length >= 8 ? `...${body.apiKey.slice(-4)}` : 'configured';
    }

    const next: StoredAiInsightsConfig = {
      enabled: body.enabled,
      allowUserOverride: true,
      provider: body.provider,
      model: body.model,
      baseUrl: body.baseUrl,
      encryptedApiKey,
      keyVersion,
      keyHint
    };

    await setSetting(userKey, next, auth.userId);
    await writeAuditLog({
      actorId: auth.userId,
      actorRole: auth.role,
      action: 'ai_insights.user_config_update',
      entityType: 'settings',
      entityId: userKey,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'] ?? '',
      afterJson: {
        enabled: next.enabled,
        provider: next.provider,
        model: next.model
      }
    });
    return sanitizeForClient(next);
  });

  // Generate AI Governance Insights for one or multiple AI systems
  app.post('/api/ai-insights/generate', { preHandler: requireFullAuth }, async (request, reply) => {
    const auth = request.auth!;
    const body = z
      .object({
        aiSystemIds: z.array(z.string().uuid()).min(1).max(15),
        focusPrompt: z.string().trim().max(1000).optional()
      })
      .parse(request.body);

    const globalCfg = await getSetting<StoredAiInsightsConfig>(
      'ai_insights_config',
      DEFAULT_AI_INSIGHTS_CONFIG
    );
    const userCfg = await getSetting<StoredAiInsightsConfig>(
      `ai_insights_user:${auth.userId}`,
      DEFAULT_AI_INSIGHTS_CONFIG
    );

    if (!globalCfg.enabled) {
      return reply.code(403).send({
        error: 'AI Insights is disabled by Administrator policy.'
      });
    }

    const useUserCfg =
      globalCfg.allowUserOverride &&
      userCfg.enabled &&
      Boolean(userCfg.encryptedApiKey);

    const activeCfg = useUserCfg ? userCfg : globalCfg;
    if (!activeCfg.encryptedApiKey) {
      return reply.code(400).send({
        error: 'No LLM API key is configured. Please configure an API key in Administration or My Security.'
      });
    }

    const systems = await db
      .select()
      .from(schema.aiSystems)
      .where(inArray(schema.aiSystems.id, body.aiSystemIds));

    if (systems.length === 0) {
      return reply.code(404).send({ error: 'No matching AI systems found.' });
    }

    for (const sys of systems) {
      const inScope = isEntityInScope(auth.role, auth.scopes, {
        organisationId: sys.organisationId,
        businessUnitId: sys.businessUnitId,
        aiSystemId: sys.id
      });
      if (!assertPermission(request, reply, 'ai_system:view', { inScope })) return;
    }

    const allAssessments = await db
      .select()
      .from(schema.assessments)
      .where(inArray(schema.assessments.aiSystemId, body.aiSystemIds))
      .orderBy(desc(schema.assessments.assessmentDate));

    const allActions = await db
      .select()
      .from(schema.actions)
      .where(inArray(schema.actions.aiSystemId, body.aiSystemIds));

    const allFindings = await db
      .select()
      .from(schema.auditFindings)
      .where(inArray(schema.auditFindings.aiSystemId, body.aiSystemIds));

    const contextBlocks = systems.map((sys) => {
      const sysAssessments = allAssessments.filter(
        (a) => a.aiSystemId === sys.id && a.status !== 'archived'
      );
      const latest = sysAssessments[0];
      const sysActions = allActions.filter((a) => a.aiSystemId === sys.id);
      const sysFindings = allFindings.filter((f) => f.aiSystemId === sys.id);

      return {
        name: sys.name,
        department: sys.department || 'Not specified',
        lifecycleStage: sys.lifecycleStage,
        deploymentType: sys.deploymentType,
        riskTier: sys.riskTier,
        targetMaturityLevel: sys.targetMaturityLevel,
        regulatoryTags: sys.regulatoryTags,
        aaefReference: sys.aaefReference,
        latestAssessment: latest
          ? {
              title: latest.title,
              status: latest.status,
              overallScore: latest.overallScore,
              dimensionScores: latest.dimensionScoresJson,
              narrativeSummary: latest.narrativeSummary
            }
          : null,
        openActions: sysActions
          .filter((a) => a.status !== 'completed' && a.status !== 'cancelled')
          .map((a) => ({ title: a.title, priority: a.priority, status: a.status })),
        auditFindings: sysFindings.map((f) => ({
          title: f.title,
          severity: f.severity,
          status: f.status
        }))
      };
    });

    const systemPrompt = [
      'You are an expert enterprise AI governance advisor using the FRAME framework (Focus, Roles, Authority, Metrics, Evaluation).',
      'Analyse the provided AI system governance data and produce concise, actionable insights in British English.',
      'Do not use em dashes anywhere in your response.',
      'Structure your response with: 1) Executive Summary, 2) Key Governance Gaps & Risks, 3) Prioritised FRAME Recommendations (by dimension).'
    ].join(' ');

    const userPrompt = [
      body.focusPrompt ? `Specific practitioner focus: ${body.focusPrompt}\n` : '',
      `AI Systems Data (JSON):\n${JSON.stringify(contextBlocks, null, 2)}`
    ].join('\n');

    const apiKey = decryptTotpSecret(activeCfg.encryptedApiKey, activeCfg.keyVersion);
    const insightText = await callLlm({
      provider: activeCfg.provider,
      model: activeCfg.model,
      baseUrl: activeCfg.baseUrl,
      apiKey,
      systemPrompt,
      userPrompt,
      approvedHosts: getApprovedHostSet(globalCfg)
    });

    await writeAuditLog({
      actorId: auth.userId,
      actorRole: auth.role,
      action: 'ai_insights.generate',
      entityType: 'ai_system',
      entityId: body.aiSystemIds.join(','),
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'] ?? '',
      afterJson: {
        provider: activeCfg.provider,
        model: activeCfg.model,
        systemCount: systems.length
      }
    });

    return {
      provider: activeCfg.provider,
      model: activeCfg.model,
      generatedAt: new Date().toISOString(),
      insights: insightText
    };
  });
}

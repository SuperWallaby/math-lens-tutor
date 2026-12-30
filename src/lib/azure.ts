import { randomUUID } from "crypto";
import type { AnalyzeQualityMode } from "./analyze-mode";
import { env } from "./env";
import { sampleAnalysis, sampleProblemSet } from "./sample";
import type { AnalyzeProgressStep } from "./analyze-steps";
import { partialAnalysisFromVision } from "./analyze-partial";
import { sanitizeGeneratedProblem } from "./problem-answer-sanitize";
import {
  calibrateProblemDifficulties,
  difficultyRubricForPrompt,
} from "./problem-difficulty";
import { GRADE_BAND_REPRESENTATIVE, matchUnitForConcept, tutorGradeContext, type GradeBand } from "./curriculum";
import {
  generatedProblemSetSchema,
  generatedProblemSetFlexibleSchema,
  normalizeVisionSolutionSteps,
  problemSolveResultSchema,
  solutionAnalysisSchema,
  tutorExpansionFromVisionSchema,
  tutorSolveAndExpandFromVisionSchema,
  visionSolutionExtractionSchema,
  type GeneratedProblemSet,
  type GeneratedProblem,
  type ProblemSolveResult,
  type SolutionAnalysis,
  type TutorExpansionFromVision,
  type TutorSolveAndExpandFromVision,
  type VisionSolutionExtraction,
} from "./types";
import { VISUALIZATION_DISABLED_PROMPT_RULES } from "./visualization-policy";

/** 흐림·저자신감 배지: 이 값 미만이면 imageQualityWarning */
const IMAGE_QUALITY_WARNING_THRESHOLD = 0.5;

/** 비전 채팅 완료(멀티모달) — gpt-4.1 등 */
const ANALYZE_TEMPERATURE = 0.22;
/** 레거시 텍스트 채팅 완료 (gpt-5 제외 배포) */
const GENERATE_TEMPERATURE = 0.45;

/**
 * GPT-5 계열 Chat Completions 는 Azure 가 `temperature` 사용자 지정을 거부하고
 * `max_tokens` 대신 `max_completion_tokens` 를 요구함(비전 경로 포함).
 */
function chatUsesGpt5StyleParameters(deploymentName: string): boolean {
  return /\bgpt-5\b/i.test(deploymentName);
}

function parseJsonFromText(text: string) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonText = fenced?.[1] ?? text;
  return JSON.parse(jsonText.trim());
}

function parseResponsesDeploymentRules(
  raw: string | undefined,
): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 모듈 로드 시 한 번만 파싱 */
const responsesDeploymentRules = parseResponsesDeploymentRules(
  env.azureOpenAiResponsesDeployments,
);

/**
 * 텍스트 전용 JSON 호출에 Responses API 를 쓸지 여부.
 * AZURE_OPENAI_RESPONSES_DEPLOYMENTS 가 있으면 그 규칙만 따르고,
 * 비어 있으면 배포 이름에 `gpt-5` 포함 시 예전과 동일하게 자동.
 */
export function deploymentUsesResponsesApi(deploymentName: string): boolean {
  if (responsesDeploymentRules.length > 0) {
    return responsesDeploymentRules.some((rule) =>
      matchesResponsesDeploymentRule(deploymentName, rule),
    );
  }
  return /\bgpt-5\b/i.test(deploymentName);
}

/** 정확 일치 또는 `규칙*` 접두사 일치 */
function matchesResponsesDeploymentRule(
  deploymentName: string,
  rule: string,
): boolean {
  if (rule.endsWith("*")) {
    const prefix = rule.slice(0, -1);
    return prefix.length > 0 && deploymentName.startsWith(prefix);
  }
  return deploymentName === rule;
}

/** 밸런스 모드 유사 문제 생성 등 별도 리전 Chat/Responses 호출 시 */
export type AzureCredentialOverride = {
  endpoint: string;
  apiKey: string;
};

function resolveBalancedTextRegionalCredentials(): AzureCredentialOverride | null {
  const rawEp = env.azureOpenAiBalancedRegionalEndpoint?.trim();
  const rawKey = env.azureOpenAiBalancedRegionalApiKey?.trim();
  if (!rawEp || !rawKey) return null;
  return { endpoint: rawEp.replace(/\/$/, ""), apiKey: rawKey };
}

function reasoningEffortForResponses(): "low" | "medium" | "high" {
  const r = env.azureOpenAiReasoningEffort.trim().toLowerCase();
  if (r === "low" || r === "medium" || r === "high") return r;
  return "medium";
}

/** Responses API 의 json_object 는 프롬프트에 json 언급이 필요함 */
function ensureJsonMention(prompt: string): string {
  if (/json/i.test(prompt)) return prompt;
  return `${prompt}\n\nReturn valid JSON only.`;
}

export function hasAzureOpenAiConfig() {
  return Boolean(
    env.azureOpenAiEndpoint &&
      env.azureOpenAiApiKey &&
      (env.azureOpenAiDeployment ||
        env.azureOpenAiDeploymentFast ||
        env.azureOpenAiDeploymentBalanced ||
        env.azureOpenAiDeploymentAccurate),
  );
}

export function resolveAzureDeploymentName(
  mode: AnalyzeQualityMode,
): string | null {
  const base = env.azureOpenAiDeployment?.trim();
  switch (mode) {
    case "fast":
      return (
        env.azureOpenAiDeploymentFast?.trim() ||
        base ||
        null
      );
    case "balanced":
      return (
        env.azureOpenAiDeploymentBalanced?.trim() ||
        base ||
        null
      );
    case "accurate":
      return (
        env.azureOpenAiDeploymentAccurate?.trim() ||
        base ||
        null
      );
    default:
      return base || null;
  }
}

/**
 * Chat Completions 로 풀이 이미지를 넣는 호출에 쓰는 배포.
 */
export function resolveVisionDeploymentName(): string | null {
  return (
    env.azureOpenAiDeploymentVision?.trim() ||
    resolveAzureDeploymentName("balanced") ||
    resolveAzureDeploymentName("fast") ||
    env.azureOpenAiDeployment?.trim() ||
    null
  );
}

function normalizeImageMimeType(file: File): string {
  const raw = (file.type ?? "").trim().toLowerCase();
  const vague =
    !raw ||
    raw === "application/octet-stream" ||
    raw === "binary/octet-stream" ||
    raw === "image/octet-stream";

  if (!vague && raw.startsWith("image/")) {
    return raw;
  }

  const name = file.name?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot) : "";
  const byExt: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".heic": "image/heic",
    ".heif": "image/heif",
  };
  if (ext && byExt[ext]) {
    return byExt[ext];
  }
  return "image/jpeg";
}

function messagesIncludeVision(
  messages: Array<{
    role: "system" | "user" | "assistant";
    content:
      | string
      | Array<
          | { type: "text"; text: string }
          | {
              type: "image_url";
              image_url: { url: string };
            }
        >;
  }>,
): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type === "image_url") return true;
    }
  }
  return false;
}

function extractResponsesApiAssistantText(data: Record<string, unknown>): string {
  if (data.error && typeof data.error === "object") {
    const err = data.error as { message?: string };
    throw new Error(
      err.message ?? JSON.stringify(data.error).slice(0, 500),
    );
  }
  const output = data.output;
  if (!Array.isArray(output)) {
    throw new Error("Responses API 응답에 output 배열이 없습니다.");
  }
  const parts: string[] = [];
  for (const item of output) {
    if (
      typeof item === "object" &&
      item !== null &&
      (item as { type?: string }).type === "message"
    ) {
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (
          typeof c === "object" &&
          c !== null &&
          (c as { type?: string }).type === "output_text" &&
          typeof (c as { text?: string }).text === "string"
        ) {
          parts.push((c as { text: string }).text);
        }
      }
    }
  }
  const text = parts.join("\n").trim();
  if (!text) throw new Error("Responses API 에서 본문 텍스트가 비었습니다.");
  return text;
}

/** GPT-5 등: Responses API 로 텍스트+JSON 결과 */
async function azureResponsesCompletionJson(params: {
  deploymentName: string;
  prompt: string;
  credentialOverride?: AzureCredentialOverride;
}): Promise<string> {
  const base = (
    params.credentialOverride?.endpoint ?? env.azureOpenAiEndpoint!
  ).replace(/\/$/, "");
  const apiKey =
    params.credentialOverride?.apiKey ?? env.azureOpenAiApiKey!;
  const apiVersion = encodeURIComponent(env.azureOpenAiResponsesApiVersion);
  const url = `${base}/openai/v1/responses?api-version=${apiVersion}`;

  const input = ensureJsonMention(params.prompt);
  const body: Record<string, unknown> = {
    model: params.deploymentName,
    input,
    reasoning: { effort: reasoningEffortForResponses() },
    text: {
      format: {
        type: "json_object",
      },
    },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": apiKey,
    },
    body: JSON.stringify(body),
  });

  const rawJson = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const msg =
      typeof rawJson.error === "object" &&
      rawJson.error !== null &&
      "message" in rawJson.error
        ? String((rawJson.error as { message?: string }).message)
        : JSON.stringify(rawJson).slice(0, 600);
    throw new Error(`Azure Responses API (${res.status}): ${msg}`);
  }

  return extractResponsesApiAssistantText(rawJson);
}

/** Chat Completions — 비전 포함 또는 레거시 텍스트 전용 배포용 */
async function azureChatCompletionJson(params: {
  deploymentName: string;
  messages: Array<{
    role: "system" | "user" | "assistant";
    content:
      | string
      | Array<
          | { type: "text"; text: string }
          | {
              type: "image_url";
              image_url: { url: string };
            }
        >;
  }>;
  temperature: number;
  maxTokens?: number;
  credentialOverride?: AzureCredentialOverride;
}): Promise<string> {
  const base = (
    params.credentialOverride?.endpoint ?? env.azureOpenAiEndpoint!
  ).replace(/\/$/, "");
  const apiKey =
    params.credentialOverride?.apiKey ?? env.azureOpenAiApiKey!;
  const deployment = encodeURIComponent(params.deploymentName);
  const apiVersion = encodeURIComponent(env.azureOpenAiApiVersion);
  const url = `${base}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;

  const usesVision = messagesIncludeVision(params.messages);
  const legacyChat = !chatUsesGpt5StyleParameters(params.deploymentName);
  const payload: Record<string, unknown> = {
    messages: params.messages,
  };
  if (legacyChat) {
    payload.temperature = params.temperature;
    payload.max_tokens = params.maxTokens ?? 4096;
  } else {
    payload.max_completion_tokens = params.maxTokens ?? 4096;
  }
  if (!usesVision) {
    payload.response_format = { type: "json_object" };
  }

  /** 멀티모달이 할당량·스로틀(429)에 자주 걸려 비전일 때만 재시도 */
  const maxAttempts = usesVision ? 5 : 1;
  let lastStatus = 0;
  let lastErrBody = "";

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": apiKey,
      },
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const text = data.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text.trim()) {
        throw new Error("Azure OpenAI 응답에 본문이 없습니다.");
      }
      return text;
    }

    lastStatus = res.status;
    lastErrBody = await res.text();
    const retryable =
      (lastStatus === 429 || lastStatus === 503) && attempt < maxAttempts - 1;
    if (!retryable) {
      break;
    }
    const ra = res.headers.get("retry-after");
    const fromHeader = ra ? parseInt(ra, 10) * 1000 : NaN;
    const backoff = Number.isFinite(fromHeader)
      ? Math.min(20_000, fromHeader)
      : Math.min(12_000, 400 * 2 ** attempt);
    await new Promise((r) => setTimeout(r, backoff));
  }

  throw new Error(
    `Azure OpenAI 오류 (${lastStatus}): ${lastErrBody.slice(0, 500)}`,
  );
}

/**
 * 텍스트 전용 JSON 완료.
 *
 * - **Chat Completions** (대부분 배포): `response_format: { type: "json_object" }` 로 응답을 JSON으로 제한
 *   (단, 메시지에 `image_url` 이 있으면 비전 호환 이슈로 `json_object` 를 붙이지 않음 → `azureChatCompletionJson`)
 * - **GPT-5 계열 Responses API**: `text.format.type: "json_object"` (`azureResponsesCompletionJson`)
 *
 * 따라서 `expandAnalysisFromVisionDraft` · `refineSolutionAnalysisForAccurateMode` 같은 **순수 텍스트** 호출은
 * 이미 API 레벨에서 JSON만 나오도록 연결되어 있다.
 */
async function completeTextOnlyJsonPrompt(params: {
  deploymentName: string;
  userPrompt: string;
  temperatureForChat: number;
  maxTokens: number;
  credentialOverride?: AzureCredentialOverride;
}): Promise<string> {
  if (deploymentUsesResponsesApi(params.deploymentName)) {
    return azureResponsesCompletionJson({
      deploymentName: params.deploymentName,
      prompt: params.userPrompt,
      credentialOverride: params.credentialOverride,
    });
  }
  return azureChatCompletionJson({
    deploymentName: params.deploymentName,
    temperature: params.temperatureForChat,
    maxTokens: params.maxTokens,
    messages: [{ role: "user", content: params.userPrompt }],
    credentialOverride: params.credentialOverride,
  });
}

/** CLI·배치 스크립트용 텍스트 JSON 완료 */
export async function completeAzureJsonPrompt(params: {
  deploymentName: string;
  userPrompt: string;
  temperatureForChat?: number;
  maxTokens?: number;
}): Promise<string> {
  return completeTextOnlyJsonPrompt({
    deploymentName: params.deploymentName,
    userPrompt: params.userPrompt,
    temperatureForChat: params.temperatureForChat ?? 0.7,
    maxTokens: params.maxTokens ?? 4096,
  });
}

function mergeVisionMetricsIntoAnalysis(
  expansion: TutorExpansionFromVision,
  vision: VisionSolutionExtraction,
  solved: ProblemSolveResult,
): SolutionAnalysis {
  const warn =
    vision.imageClarityScore < IMAGE_QUALITY_WARNING_THRESHOLD ||
    vision.extractionConfidence < IMAGE_QUALITY_WARNING_THRESHOLD;
  return {
    ...expansion,
    problemText: vision.problemText,
    extractedStudentAnswer: vision.extractedStudentAnswer,
    inferredCorrectAnswer: solved.inferredCorrectAnswer,
    referenceSolutionSteps: solved.referenceSolutionSteps,
    solutionSteps: normalizeVisionSolutionSteps(vision.solutionSteps),
    imageQualityWarning: warn,
    visionImageClarityScore: vision.imageClarityScore,
    visionExtractionConfidence: vision.extractionConfidence,
  };
}

/**
 * 2단계-A: 인쇄된 문제 지문만으로 정답·모범 풀이 (학생 손글씨 OCR 은 보지 않음).
 * 추정 정답은 이 결과를 우선한다.
 */
export async function solveProblemFromVisionText(
  problemText: string,
  options: { deploymentName: string },
): Promise<ProblemSolveResult> {
  if (!hasAzureOpenAiConfig()) {
    return {
      inferredCorrectAnswer: sampleAnalysis.inferredCorrectAnswer,
      referenceSolutionSteps: [...sampleAnalysis.solutionSteps],
    };
  }

  const prompt = `You are an expert Korean middle/high school mathematics solver.

Solve ONLY from the printed problem below. You do NOT see any student handwriting.

Problem (from OCR of the worksheet):
${problemText}

Tasks:
1) Solve completely with rigorous case analysis. For "가능한 a의 개수", "몇 개", "총 몇" questions, the final answer must be ONE non-negative integer (or simplified fraction if the problem asks for a fraction).
2) List referenceSolutionSteps: 4–12 short steps in Korean showing YOUR correct reasoning (KaTeX $...$ for math). These are the model answer steps, not student work.
3) Set inferredCorrectAnswer to the final answer only (compact; KaTeX allowed). For counting problems use digits like "17" not prose.

Rules:
- Do not copy numbers from any student notes (you were not given any).
- Check absolute value inequalities carefully (e.g. $|a| \\le a$ forces $a \\ge 0$).
- Divisor-count conditions: enumerate all cases, then count distinct valid values.
- Double-check the final count before responding.

Return JSON only:
{
  "inferredCorrectAnswer": "string",
  "referenceSolutionSteps": ["string", "..."]
}`;

  const raw = await completeTextOnlyJsonPrompt({
    deploymentName: options.deploymentName,
    userPrompt: prompt,
    temperatureForChat: ANALYZE_TEMPERATURE,
    maxTokens: 8192,
  });

  return problemSolveResultSchema.parse(parseJsonFromText(raw));
}

/** 1단계: 이미지에서 문제·손글씀 풀이 단계·답 + 이미지 품질만 */
export async function extractSolutionImageVision(
  file: File,
  options: { deploymentName: string },
): Promise<VisionSolutionExtraction> {
  if (!hasAzureOpenAiConfig()) {
    return {
      problemText: sampleAnalysis.problemText,
      extractedStudentAnswer: sampleAnalysis.extractedStudentAnswer,
      solutionSteps: [...sampleAnalysis.solutionSteps],
      imageClarityScore: 1,
      extractionConfidence: 1,
      uncertainMarks: [],
    };
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const mime = normalizeImageMimeType(file);
  const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;

  const prompt = `You are a strict transcription model for Korean math worksheets. Look at ONE student solution photo.

Extract only what is visibly written or strongly implied by the student's handwriting. You are not a math solver: do not tutor, infer the textbook answer, judge right/wrong, repair algebra, complete missing lines, normalize the student's math, or convert wrong work into a correct solution.

Uncertainty policy:
- Do not guess ambiguous handwriting. Digits that look alike (5/6, 1/7, 0/6), signs (+/−), and smeared fractions stay unresolved.
- Put the unreadable piece in the transcription as [unclear]. Do not append a guessed digit with (?).
- uncertainMarks: at most 2 items, only for symbols a student can settle in one tap. excerpt must be the exact substring "[unclear]" or another short verbatim snippet from problemText, extractedStudentAnswer, or solutionSteps. question is one short Korean question. options are 2–4 concrete readings (the symbol only, not a sentence).
- If the page is clear, return uncertainMarks as [].
- Lower extractionConfidence when any [unclear] remains.

1) **problemText**: Full problem statement/instructions visible on the sheet (Korean; KaTeX $...$ for math where written). Preserve visible numbering and conditions.

2) **extractedStudentAnswer**: Use the student's final/boxed/circled answer when marked. If the mark is unclear but a final answer is strongly suggested, include the best guess with (?). If no final answer is reasonably identifiable, return an empty string "". Do not infer the correct textbook answer.

3) **solutionSteps**: Each visible line or logical step of the student's **handwritten work**, in reading order (top-to-bottom, left-to-right). One array element per step/line. Transcribe faithfully; use KaTeX $...$ for formulas as they appear. If only scratch with no clear order, keep the best visible reading order. Do not add teaching commentary.

4) **imageClarityScore** (0.0–1.0):
- 0.90–1.00: all text and symbols comfortably readable
- 0.70–0.89: mostly readable, minor ambiguity
- 0.50–0.69: some important symbols/lines ambiguous
- below 0.50: blurry, low-resolution, dark, glare, or not comfortably readable

5) **extractionConfidence** (0.0–1.0): Confidence that the strings above match what is on the paper. Lower this if any formula, sign, exponent, denominator, or final answer is uncertain.

Return only JSON matching this exact shape:
{
  "problemText": "string",
  "extractedStudentAnswer": "string",
  "solutionSteps": ["string", "..."],
  "imageClarityScore": 0.0,
  "extractionConfidence": 0.0,
  "uncertainMarks": [{"excerpt":"[unclear]","question":"네가 쓴 숫자는 무엇이야?","options":["5","6"]}]
}`;

  const text = await azureChatCompletionJson({
    deploymentName: options.deploymentName,
    temperature: ANALYZE_TEMPERATURE,
    maxTokens: 4096,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
  });

  const parsed = parseJsonFromText(text);
  if (parsed && typeof parsed === "object") {
    const row = parsed as Record<string, unknown>;
    const marks = Array.isArray(row.uncertainMarks) ? row.uncertainMarks : [];
    row.uncertainMarks = marks
      .flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const mark = item as Record<string, unknown>;
        const excerpt = String(mark.excerpt ?? "").trim().slice(0, 80);
        const question = String(mark.question ?? "").trim().slice(0, 80);
        const options = Array.isArray(mark.options)
          ? mark.options
              .map((opt) => String(opt).trim().slice(0, 24))
              .filter(Boolean)
              .slice(0, 4)
          : [];
        if (!excerpt || !question || options.length < 2) return [];
        return [{ excerpt, question, options }];
      })
      .slice(0, 2);
  }

  return visionSolutionExtractionSchema.parse(parsed);
}

/** 2단계: 텍스트 전용 튜터 모델 — 나머지 분석 채우기 */
export async function expandAnalysisFromVisionDraft(
  vision: VisionSolutionExtraction,
  options: {
    deploymentName: string;
    mode: AnalyzeQualityMode;
    solved: ProblemSolveResult;
    grade?: string | null;
  },
): Promise<SolutionAnalysis> {
  if (!hasAzureOpenAiConfig()) {
    const expansion: TutorExpansionFromVision = {
      problemText: sampleAnalysis.problemText,
      extractedStudentAnswer: sampleAnalysis.extractedStudentAnswer,
      inferredCorrectAnswer: options.solved.inferredCorrectAnswer,
      confidence: sampleAnalysis.confidence,
      errorSummary: sampleAnalysis.errorSummary,
      weakConcepts: sampleAnalysis.weakConcepts,
      recommendedFocus: sampleAnalysis.recommendedFocus,
      listTitle: sampleAnalysis.listTitle,
    };
    return mergeVisionMetricsIntoAnalysis(expansion, vision, options.solved);
  }

  const gradeCtx = tutorGradeContext(options.grade);
  const prompt = `You are an expert Korean mathematics tutor — **text-only**. You do not see the photo.

${gradeCtx.promptBlock}

A separate solver already computed the **authoritative correct answer** from the printed problem only:
- inferredCorrectAnswer (authoritative): ${JSON.stringify(options.solved.inferredCorrectAnswer)}
- referenceSolutionSteps (model solution): ${JSON.stringify(options.solved.referenceSolutionSteps, null, 2)}

Vision OCR JSON (student photo — may include scratch notes, prime lists, etc.):
${JSON.stringify(vision, null, 2)}

IMPORTANT:
- vision.solutionSteps are **student handwriting / scratch notes**, NOT the model solution. Numbers in solutionSteps (e.g. lists of primes) are NOT automatically the student's final answer.
- The student's final answer is **only** vision.extractedStudentAnswer.
- Compare the student to the authoritative answer and referenceSolutionSteps above.
- If the vision text contains [unclear], do not invent that symbol and do not call the gap a missing concept. Say that part of the handwriting could not be read.

Your tasks:
1) Copy inferredCorrectAnswer **exactly** as given above (same string).
2) Write errorSummary (short, Korean): is the student correct? What went wrong?
3) List weakConcepts and recommendedFocus (Korean); empty arrays if unknown.
4) Set confidence ∈ [0,1] for your diagnosis quality.
5) listTitle: one short Korean phrase (8–28 chars) naming the problem type for a list UI — **no math symbols, no LaTeX, no numbers-only**.

RULES:
- Repeat problemText and extractedStudentAnswer **verbatim** from the vision JSON.
- Do NOT output solutionSteps or referenceSolutionSteps (server attaches them).

Return JSON with exactly these keys:
problemText, extractedStudentAnswer, inferredCorrectAnswer, confidence, errorSummary, weakConcepts, recommendedFocus, listTitle

Use Korean for prose. KaTeX $...$ for math in errorSummary.`;

  // 위 프롬프트와 별개로, 출력 형식은 completeTextOnlyJsonPrompt 안에서
  // Chat: response_format=json_object / Responses: text.format=json_object 로 이미 강제됨.
  const raw = await completeTextOnlyJsonPrompt({
    deploymentName: options.deploymentName,
    userPrompt: prompt,
    temperatureForChat: ANALYZE_TEMPERATURE,
    maxTokens: 8192,
  });

  const expansion = tutorExpansionFromVisionSchema.parse(parseJsonFromText(raw));
  return mergeVisionMetricsIntoAnalysis(expansion, vision, options.solved);
}

/**
 * 정답 풀이 + 진단을 한 번의 텍스트 호출로 처리 (정확도 유지, 왕복 1회 절감).
 */
export async function solveAndExpandFromVision(
  vision: VisionSolutionExtraction,
  options: {
    deploymentName: string;
    mode: AnalyzeQualityMode;
    grade?: string | null;
  },
): Promise<SolutionAnalysis> {
  if (!hasAzureOpenAiConfig()) {
    const solved: ProblemSolveResult = {
      inferredCorrectAnswer: sampleAnalysis.inferredCorrectAnswer,
      referenceSolutionSteps: sampleAnalysis.referenceSolutionSteps ?? [
        ...sampleAnalysis.solutionSteps,
      ],
    };
    return expandAnalysisFromVisionDraft(vision, {
      deploymentName: options.deploymentName,
      mode: options.mode,
      solved,
      grade: options.grade,
    });
  }

  const gradeCtx = tutorGradeContext(options.grade);
  const prompt = `You are an expert Korean mathematics tutor — **text-only**. You do not see the photo.

${gradeCtx.promptBlock}

Vision OCR JSON (student photo — may include scratch notes):
${JSON.stringify(vision, null, 2)}

Work in two strict phases in one response:

**Phase A — Solve (printed problem only)**
- Use ONLY vision.problemText. Ignore vision.solutionSteps and any student scratch lists (e.g. prime lists) for solving.
- Solve completely with rigorous case analysis. For counting questions ("가능한 a의 개수", "몇 개"), inferredCorrectAnswer must be ONE non-negative integer (or simplified fraction if asked).
- referenceSolutionSteps: 4–8 short Korean steps with KaTeX $...$ for YOUR model solution (not student handwriting).
- Each referenceSolutionSteps item must be one visual step, ideally 35–70 Korean characters.
- Prefer this shape per item: "짧은 설명. $짧은 식$" or "따라서 $결론$입니다."
- Do NOT put several sentences, long derivations, or multiple "따라서/그러므로/이때" transitions in one item.
- If a formula is too long for one mobile line, put it in display math with $$...$$ inside that same item.
- Check absolute value inequalities (e.g. $|a| \\le a$ forces $a \\ge 0$) and divisor-count cases.

**Phase B — Diagnose (student vs your answer)**
- vision.solutionSteps are **student handwriting / scratch**, NOT your solution.
- The student's final answer is **only** vision.extractedStudentAnswer.
- Compare the student to your Phase A answer.
- problemText and extractedStudentAnswer: copy **verbatim** from the vision JSON.
- errorSummary (Korean): correct or what went wrong. weakConcepts, recommendedFocus (Korean arrays; empty if none).
- listTitle: short Korean list label (8–28 chars), no math/LaTeX.
- confidence ∈ [0,1] for diagnosis quality.

Return JSON only with exactly these keys:
problemText, extractedStudentAnswer, inferredCorrectAnswer, referenceSolutionSteps, confidence, errorSummary, weakConcepts, recommendedFocus, listTitle

Use Korean for prose. KaTeX $...$ in errorSummary and steps.`;

  const raw = await completeTextOnlyJsonPrompt({
    deploymentName: options.deploymentName,
    userPrompt: prompt,
    temperatureForChat: ANALYZE_TEMPERATURE,
    maxTokens: 8192,
  });

  const combined: TutorSolveAndExpandFromVision =
    tutorSolveAndExpandFromVisionSchema.parse(parseJsonFromText(raw));
  const solved: ProblemSolveResult = {
    inferredCorrectAnswer: combined.inferredCorrectAnswer,
    referenceSolutionSteps: combined.referenceSolutionSteps,
  };
  const expansion: TutorExpansionFromVision = {
    problemText: combined.problemText,
    extractedStudentAnswer: combined.extractedStudentAnswer,
    inferredCorrectAnswer: combined.inferredCorrectAnswer,
    confidence: combined.confidence,
    errorSummary: combined.errorSummary,
    weakConcepts: combined.weakConcepts,
    recommendedFocus: combined.recommendedFocus,
    listTitle: combined.listTitle,
  };
  return mergeVisionMetricsIntoAnalysis(expansion, vision, solved);
}

export async function analyzeSolutionImage(
  file: File,
  options: {
    deploymentName: string;
    textDeploymentName: string;
    mode: AnalyzeQualityMode;
    grade?: string | null;
    onProgress?: (step: Extract<AnalyzeProgressStep, "vision" | "tutor">) => void;
    onPartial?: (payload: {
      step: "vision" | "tutor";
      analysis: SolutionAnalysis;
    }) => void;
  },
): Promise<SolutionAnalysis> {
  options.onProgress?.("vision");
  const vision = await extractSolutionImageVision(file, {
    deploymentName: options.deploymentName,
  });
  options.onPartial?.({
    step: "vision",
    analysis: partialAnalysisFromVision(vision),
  });
  options.onProgress?.("tutor");
  const analysis = await solveAndExpandFromVision(vision, {
    deploymentName: options.textDeploymentName,
    mode: options.mode,
    grade: options.grade,
  });
  options.onPartial?.({ step: "tutor", analysis });
  if (typeof console !== "undefined") {
    console.log("[study:azure:vision]", {
      deployment: options.deploymentName,
      extractedStudentAnswer: vision.extractedStudentAnswer.slice(0, 120),
      solutionStepsCount: vision.solutionSteps.length,
      imageClarityScore: vision.imageClarityScore,
      extractionConfidence: vision.extractionConfidence,
    });
    console.log("[study:azure:tutor]", {
      deployment: options.textDeploymentName,
      mode: options.mode,
      inferredCorrectAnswer: analysis.inferredCorrectAnswer.slice(0, 120),
      referenceStepsCount: analysis.referenceSolutionSteps?.length ?? 0,
      confidence: analysis.confidence,
    });
  }
  return analysis;
}

/**
 * 정확 모드 전용: 텍스트 모델이 채운 분석을 추론 모델로 재검증·교정합니다.
 */
export async function refineSolutionAnalysisForAccurateMode(
  draft: SolutionAnalysis,
  options: {
    deploymentName: string;
    mode: AnalyzeQualityMode;
    grade?: string | null;
  },
): Promise<SolutionAnalysis> {
  if (options.mode !== "accurate") {
    return draft;
  }
  if (!hasAzureOpenAiConfig()) {
    return draft;
  }

  const gradeCtx = tutorGradeContext(options.grade);
  const prompt = `You are an expert Korean mathematics tutor conducting a careful second-pass review.

${gradeCtx.promptBlock}

The JSON below blends (A) **vision-only OCR** (problem, handwriting solution steps, final answer) plus image-quality scores, and (B) a **subsequent text-only** tutor pass. Treat the OCR fields as photo evidence, not as text you can freely rewrite. **풀이 단계(solutionSteps)는 비전 전용**이라 이 단계에서는 바꾸지 않는다(서버가 유지).

Your tasks:
1) Keep problemText and extractedStudentAnswer verbatim unless the draft contains obvious formatting/JSON corruption. Do not correct OCR based on mathematical expectation alone.
2) Improve correctness of inferredCorrectAnswer and tie errorSummary / weakConcepts / recommendedFocus to the student's work shown in the draft's solutionSteps (read-only context).
3) Adjust confidence ∈ [0,1] appropriately.
4) Keep factual alignment with what was transcribed from the photo.

Draft JSON to refine:
${JSON.stringify(draft, null, 2)}

Return a single JSON object with these keys: problemText, extractedStudentAnswer, inferredCorrectAnswer, confidence, errorSummary, weakConcepts, recommendedFocus, listTitle.
(Omit solutionSteps from your reply—it will be taken from the draft server-side.)
Copy problemText and extractedStudentAnswer exactly from the draft unless the exception in task (1) applies.
Keep readable LaTeX: inline formulas in $ ... $ and display formulas in $$ ... $$ wherever math appears. Preserve JSON escaping rules for backslashes.`;
  const raw = await completeTextOnlyJsonPrompt({
    deploymentName: options.deploymentName,
    userPrompt: prompt,
    temperatureForChat: ANALYZE_TEMPERATURE,
    maxTokens: 8192,
  });

  const parsedJson = parseJsonFromText(raw);
  if (
    typeof parsedJson !== "object" ||
    parsedJson === null ||
    Array.isArray(parsedJson)
  ) {
    throw new Error("정확 모드 재검토 응답이 JSON 객체가 아닙니다.");
  }
  const refined = solutionAnalysisSchema.parse({
    ...(parsedJson as Record<string, unknown>),
    solutionSteps: draft.solutionSteps,
    referenceSolutionSteps: draft.referenceSolutionSteps ?? [],
    imageQualityWarning: draft.imageQualityWarning,
    visionImageClarityScore: draft.visionImageClarityScore,
    visionExtractionConfidence: draft.visionExtractionConfidence,
  });
  return refined;
}

export async function generateSimilarProblems(
  analysis: SolutionAnalysis,
  submissionId: string,
  options: {
    deploymentName: string;
    mode: AnalyzeQualityMode;
    problemSetId?: string;
    /** 비전 OCR 직후(튜터 병렬) — problemText·학생 풀이만으로 유사 유형 생성 */
    fromVisionOcrOnly?: boolean;
    /** 기본 5. 문제 은행 보충 시 1~5 */
    problemCount?: number;
    /** 학생 학년대 — 난이도는 이 학년·단원 기준 상대값 */
    gradeBand?: GradeBand;
    /** 더 어려운 문제 세트/교체 */
    preferHarder?: boolean;
  },
): Promise<GeneratedProblemSet> {
  const count = Math.min(5, Math.max(1, options.problemCount ?? 5));

  if (!hasAzureOpenAiConfig()) {
    const id = options.problemSetId ?? randomUUID();
    return {
      ...sampleProblemSet,
      id,
      submissionId,
      problems: sampleProblemSet.problems.slice(0, count),
    };
  }

  const setId = options.problemSetId ?? randomUUID();
  const visionOnly = options.fromVisionOcrOnly === true;
  const gradeBand = options.gradeBand ?? "m1";
  const matchedUnit = matchUnitForConcept(
    analysis.weakConcepts[0] ?? analysis.recommendedFocus[0] ?? "",
    GRADE_BAND_REPRESENTATIVE[gradeBand],
  );
  const promptIntro = visionOnly
    ? `Create ${count} similar Korean math practice problems from this worksheet photo OCR (tutor diagnosis may still be running in parallel).

OCR snapshot:
${JSON.stringify(analysis, null, 2)}

Use problemText, extractedStudentAnswer, and solutionSteps (student handwriting). inferredCorrectAnswer or errorSummary may be empty — infer the likely weak concept from the problem type and visible student work. Do not wait for a full diagnosis.
Ignore imageQualityWarning, visionImageClarityScore, and visionExtractionConfidence except to avoid over-trusting ambiguous OCR.`
    : `Create ${count} similar Korean math practice problems based on this student's mistake analysis.

Analysis:
${JSON.stringify(analysis, null, 2)}

Use only the learning-relevant fields: problemText, inferredCorrectAnswer, errorSummary, weakConcepts, recommendedFocus, and the student's transcribed solutionSteps. Ignore imageQualityWarning, visionImageClarityScore, and visionExtractionConfidence except to avoid over-trusting ambiguous OCR.`;

  const prompt = `${promptIntro}

Return JSON only matching this exact shape:
{
  "id": "${setId}",
  "submissionId": "${submissionId}",
  "title": "string",
  "learningGoal": "string",
  "problems": [
    {
      "id": "string",
      "type": "multiple_choice",
      "title": "string",
      "prompt": "string",
      "choices": [{"id":"1","label":"string"},{"id":"2","label":"string"},{"id":"3","label":"string"},{"id":"4","label":"string"},{"id":"5","label":"string"}],
      "correctAnswer": "string",
      "explanation": "string",
      "difficulty": "easy",
      "conceptTags": ["string"],
      "answerFormat": "short_numeric",
      "chart": null,
      "jsxGraph": null,
      "visualizationData": null,
      "solutionVisualizationData": null
    }
  ]
}

Rules:
${difficultyRubricForPrompt({ gradeBand, unitName: matchedUnit?.name, unitSubtitle: matchedUnit?.subtitle, problemCount: count })}
${options.preferHarder ? "- IMPORTANT: All problems must be medium or hard for this grade/unit (no easy). Prefer hard when the concept allows." : ""}
- id must be exactly "${setId}" and submissionId exactly "${submissionId}".
- Exactly ${count} problems.
- Mix multiple_choice and free_response when useful.
- Multiple choice problems must have choice ids "1" through "5".
- Choice "label" text must NOT include leading numbers or markers (no "1.", "1)", "①", etc.) — the app adds numbering.
- For multiple_choice, correctAnswer must be the **exact label text** of the correct option (same string as one choice's "label"), never only the choice id "1".."5".
- For free_response, set answerFormat:
  - short_numeric: single number/digit only (sequence fill, counting, arithmetic result, one numeric value)
  - short_answer: one short word or label only (under ~12 chars, e.g. "나반", "가능", "12")
- NEVER use long_solution. NEVER ask students to write expressions, factorizations, proofs, or multi-step work as the answer.
- For factorization, prime factorization, simplifying expressions, or "풀어 쓰시오" tasks: use **multiple_choice** OR rephrase to a single numeric fact (e.g. "가장 큰 소인수", "x의 값", "계수").
- free_response correctAnswer must be a single number or very short text (max ~12 chars). No LaTeX expressions, no ×, no parentheses products, no commas joining sentences.
- Omit answerFormat for multiple_choice.
- conceptTags: 1–2 tags only; first tag is the primary concept name.
${VISUALIZATION_DISABLED_PROMPT_RULES}
- 각 문제 객체에 chart, jsxGraph, visualizationData, solutionVisualizationData 키는 포함하되 값은 null.
- 문제·선지·설명은 한국어.
- 모든 수학 식은 LaTeX와 동일 규격: 인라인 $ ... $ , 블록 $$ ... $$. JSON 문자열에서 역슬래시(\\) 규칙을 지킨다. 원화 기호 때문에 단일 $만 쓰지 말 것(숫자만으로 표현).

Make the problems similar enough to train the missing concept, but not identical.`;

  const balancedRegionalCredential =
    options.mode === "balanced"
      ? resolveBalancedTextRegionalCredentials()
      : null;

  const text = await completeTextOnlyJsonPrompt({
    deploymentName: options.deploymentName,
    userPrompt: prompt,
    temperatureForChat: GENERATE_TEMPERATURE,
    maxTokens: 8192,
    ...(balancedRegionalCredential
      ? { credentialOverride: balancedRegionalCredential }
      : {}),
  });

  const parsed = generatedProblemSetFlexibleSchema.parse({
    ...parseJsonFromText(text),
    id: setId,
    submissionId,
  });
  return {
    ...parsed,
    id: setId,
    submissionId,
    problems: calibrateProblemDifficulties(
      parsed.problems.slice(0, count).map((problem) => ({
        ...sanitizeGeneratedProblem(problem),
        source: "generated" as const,
      })),
      { gradeBand, unitId: matchedUnit?.id },
    ),
  };
}

export async function generateCurriculumUnitProblems(
  unit: import("./curriculum").CurriculumUnit,
  gradeBand: import("./curriculum").GradeBand,
  options: {
    deploymentName: string;
    mode: AnalyzeQualityMode;
    problemSetId?: string;
    problemCount?: number;
    preferHarder?: boolean;
  },
): Promise<GeneratedProblemSet> {
  const count = Math.min(5, Math.max(1, options.problemCount ?? 5));
  const submissionId = `curriculum:${unit.id}`;

  if (!hasAzureOpenAiConfig()) {
    const id = options.problemSetId ?? randomUUID();
    return {
      ...sampleProblemSet,
      id,
      submissionId,
      title: `${unit.name} 연습`,
      learningGoal: unit.subtitle,
      problems: sampleProblemSet.problems.slice(0, count).map((problem, index) => ({
        ...problem,
        id: `${id}-p${index + 1}`,
        conceptTags: unit.keywords.length > 0 ? unit.keywords.slice(0, 2) : problem.conceptTags,
      })),
    };
  }

  const setId = options.problemSetId ?? randomUUID();
  const bandLabel =
    {
      e12: "초1~2",
      e34: "초3~4",
      e56: "초5~6",
      m1: "중1",
      m2: "중2",
      m3: "중3",
      h1: "고1",
      h2: "고2",
      h3: "고3",
    }[gradeBand] ?? gradeBand;

  const prompt = `Create ${count} Korean math practice problems for this curriculum unit.

Grade band: ${bandLabel}
Section: ${unit.section}
Unit: ${unit.name}
Focus: ${unit.subtitle}
Keywords: ${unit.keywords.join(", ")}

Return JSON only matching this exact shape:
{
  "id": "${setId}",
  "submissionId": "${submissionId}",
  "title": "string",
  "learningGoal": "string",
  "problems": [
    {
      "id": "string",
      "type": "multiple_choice",
      "title": "string",
      "prompt": "string",
      "choices": [{"id":"1","label":"string"},{"id":"2","label":"string"},{"id":"3","label":"string"},{"id":"4","label":"string"},{"id":"5","label":"string"}],
      "correctAnswer": "string",
      "explanation": "string",
      "difficulty": "easy",
      "conceptTags": ["string"],
      "answerFormat": "short_numeric",
      "chart": null,
      "jsxGraph": null,
      "visualizationData": null,
      "solutionVisualizationData": null
    }
  ]
}

Rules:
${difficultyRubricForPrompt({
  gradeBand,
  unitName: unit.name,
  unitSubtitle: unit.subtitle,
  problemCount: count,
})}
${options.preferHarder ? "- IMPORTANT: All problems must be medium or hard for this grade/unit (no easy)." : ""}
- id must be exactly "${setId}" and submissionId exactly "${submissionId}".
- Exactly ${count} problems aligned with the unit focus (not generic filler).
- Mix multiple_choice and free_response when useful.
- Multiple choice problems must have choice ids "1" through "5".
- Choice "label" text must NOT include leading numbers or markers (no "1.", "1)", "①", etc.) — the app adds numbering.
- For multiple_choice, correctAnswer must be the **exact label text** of the correct option.
- For free_response, set answerFormat: short_numeric OR short_answer only (see similar-problems rules). NEVER long_solution or expression answers.
- For factorization / 소인수분해 / 인수분해 / 식 작성 tasks: prefer **multiple_choice**, or ask one numeric result (e.g. largest prime factor).
- conceptTags: 1–2 tags only; first tag is primary concept.
${VISUALIZATION_DISABLED_PROMPT_RULES}
- Each problem must include chart, jsxGraph, visualizationData, solutionVisualizationData keys with null values.
- Problems, choices, explanations in Korean. Difficulty appropriate for ${bandLabel}.
- All math in LaTeX: inline $ ... $, block $$ ... $$.
- conceptTags should include relevant keywords from the unit.
- Do not copy textbook wording verbatim; create original training items.`;

  const balancedRegionalCredential =
    options.mode === "balanced"
      ? resolveBalancedTextRegionalCredentials()
      : null;

  const text = await completeTextOnlyJsonPrompt({
    deploymentName: options.deploymentName,
    userPrompt: prompt,
    temperatureForChat: GENERATE_TEMPERATURE,
    maxTokens: 8192,
    ...(balancedRegionalCredential
      ? { credentialOverride: balancedRegionalCredential }
      : {}),
  });

  const parsed = generatedProblemSetFlexibleSchema.parse({
    ...parseJsonFromText(text),
    id: setId,
    submissionId,
  });

  return {
    ...parsed,
    id: setId,
    submissionId,
    title: parsed.title || `${unit.name} 연습`,
    learningGoal: parsed.learningGoal || unit.subtitle,
    problems: calibrateProblemDifficulties(
      parsed.problems.slice(0, count).map((problem) => ({
        ...sanitizeGeneratedProblem(problem),
        source: "generated" as const,
      })),
      { gradeBand, unitId: unit.id },
    ),
  };
}

function fallbackPracticeWrongFeedback(
  expectedAnswer: string,
  explanation: string,
): string {
  const tail = explanation.trim();
  return tail.length > 0
    ? `정답은 ${expectedAnswer}입니다. ${tail}`
    : `정답은 ${expectedAnswer}입니다.`;
}

/** 연습 문제 오답 — 학년·학생 답안에 맞춘 짧은 해설 */
export async function generatePracticeWrongAnswerFeedback(params: {
  problem: GeneratedProblem;
  submittedAnswer: string;
  expectedAnswer: string;
  grade?: string | null;
  deploymentName: string;
}): Promise<string> {
  const fallback = fallbackPracticeWrongFeedback(
    params.expectedAnswer,
    params.problem.explanation,
  );

  if (!hasAzureOpenAiConfig()) {
    return fallback;
  }

  const gradeCtx = tutorGradeContext(params.grade);
  const concepts = (params.problem.conceptTags ?? []).filter(Boolean).join(", ");

  const prompt = `You are a Korean math tutor giving brief wrong-answer feedback after a practice quiz.

${gradeCtx.promptBlock}

Problem prompt:
${params.problem.prompt}

Student's submitted answer: ${params.submittedAnswer}
Correct answer: ${params.expectedAnswer}
${concepts ? `Concept tags: ${concepts}` : ""}
Reference explanation (may be generic — adapt, do not copy blindly):
${params.problem.explanation}

Write 2–4 short Korean sentences:
- Explain why the student's answer is wrong or what they likely misunderstood
- Give a hint toward the correct approach (do not just repeat the correct value)
- Match vocabulary and depth to the student's grade level
- Use KaTeX inline $...$ only when needed for math

Return JSON only: {"feedback":"string"}`;

  try {
    const raw = await completeTextOnlyJsonPrompt({
      deploymentName: params.deploymentName,
      userPrompt: prompt,
      temperatureForChat: GENERATE_TEMPERATURE,
      maxTokens: 1024,
    });
    const parsed = parseJsonFromText(raw) as { feedback?: unknown };
    if (typeof parsed.feedback === "string" && parsed.feedback.trim().length > 0) {
      return parsed.feedback.trim();
    }
  } catch (error) {
    if (typeof console !== "undefined") {
      console.warn("[study:practice-feedback]", error);
    }
  }

  return fallback;
}

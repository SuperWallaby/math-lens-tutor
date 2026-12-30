import { z } from "zod";

import { completeAzureJsonPrompt, hasAzureOpenAiConfig } from "./azure";

export type StuckWrong = {
  title: string;
  prompt: string;
  studentAnswer: string;
  feedback: string;
};

export type StuckAnswer = {
  question: string;
  answer: string;
};

const optionSchema = z.object({
  id: z.string().trim().min(1).max(12),
  label: z.string().trim().min(1).max(80),
});

const questionSchema = z.object({
  id: z.string().trim().min(1).max(20),
  kind: z.enum(["choice", "text"]),
  prompt: z.string().trim().min(1).max(140),
  options: z.array(optionSchema).max(4).default([]),
});

const surveySchema = z.object({
  questions: z.array(questionSchema).min(2).max(4),
});

const commentSchema = z.object({
  cause: z.string().trim().min(1).max(400),
  remedy: z.string().trim().min(1).max(400),
});

export type StuckSurvey = z.infer<typeof surveySchema>;
export type StuckComment = z.infer<typeof commentSchema>;

function clip(value: string, max: number) {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function parseJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  return JSON.parse((fenced?.[1] ?? text).trim());
}

export function fallbackStuckSurvey(concept: string): StuckSurvey {
  return {
    questions: [
      {
        id: "where",
        kind: "choice",
        prompt: `${concept}에서 어디가 막혔나요?`,
        options: [
          { id: "a", label: "공식을 떠올리지 못했다" },
          { id: "b", label: "공식은 아는데 어디에 쓸지 몰랐다" },
          { id: "c", label: "식을 세운 뒤 계산이 꼬였다" },
          { id: "d", label: "무엇을 구하는지부터 헷갈렸다" },
        ],
      },
      {
        id: "same",
        kind: "choice",
        prompt: `비슷한 ${concept} 문제에서도 같은 곳에서 멈췄나요?`,
        options: [
          { id: "a", label: "매번 같은 곳에서 멈췄다" },
          { id: "b", label: "문제는 달랐는데 느낌은 같았다" },
          { id: "c", label: "어떤 문제는 됐고 어떤 문제는 안 됐다" },
          { id: "d", label: "잘 모르겠다" },
        ],
      },
      {
        id: "note",
        kind: "text",
        prompt: `${concept} 문제를 풀다 막힌 순간을 그대로 적어 주세요.`,
        options: [],
      },
    ],
  };
}

export function fallbackStuckComment(params: {
  concept: string;
  answers: StuckAnswer[];
}): StuckComment {
  const note = params.answers
    .map((item) => item.answer.trim())
    .filter((item) => item.length >= 8)
    .at(-1);
  const picked = params.answers
    .map((item) => item.answer.trim())
    .filter((item) => item.length > 0 && item.length < 40);

  const cause = note
    ? `${params.concept}에서 반복된 이유는 이렇게 적었어요. ${note}`
    : `${params.concept}을 여러 번 틀렸고, 고른 말은 “${picked[0] ?? "같은 곳에서 멈춤"}” 쪽이에요.`;

  return {
    cause,
    remedy: `다음 ${params.concept} 문제는 그 지점만 먼저 적고 풀어 보세요.`,
  };
}

function surveyLooksUsable(survey: StuckSurvey) {
  const choices = survey.questions.filter((item) => item.kind === "choice");
  const texts = survey.questions.filter((item) => item.kind === "text");
  if (choices.length < 1 || texts.length !== 1) return false;
  return choices.every((item) => item.options.length >= 3);
}

function wrongLines(wrongs: StuckWrong[]) {
  return wrongs
    .slice(0, 5)
    .map((item, index) => {
      return [
        `${index + 1}. ${clip(item.title, 80)}`,
        `문제: ${clip(item.prompt, 280)}`,
        `학생 답: ${clip(item.studentAnswer, 80)}`,
        `기존 피드백: ${clip(item.feedback, 180)}`,
      ].join("\n");
    })
    .join("\n\n");
}

export async function buildStuckSurvey(params: {
  deploymentName: string | null;
  concept: string;
  wrongs: StuckWrong[];
}): Promise<StuckSurvey> {
  const fallback = fallbackStuckSurvey(params.concept);
  if (!params.deploymentName || !hasAzureOpenAiConfig()) return fallback;

  const prompt = `한국 중고등 수학 학생에게, 같은 개념을 반복해서 틀린 뒤에 물어보는 짧은 설문을 만드세요.
개념: ${params.concept}

틀린 문제:
${wrongLines(params.wrongs)}

규칙:
- 습관, 성격, 불안 점수를 묻지 마세요.
- 이 개념의 풀이 중 어디서 멈췄는지만 묻습니다.
- 고르는 문항 2개, 직접 쓰는 문항 1개.
- 고르는 문항은 선택지 4개. 선택지는 이 개념의 실제 막힘이어야 합니다.
- 문항과 선택지는 짧은 한국어. 출판된 심리검사 문장을 베끼지 마세요.
- JSON만 반환:
{"questions":[{"id":"q1","kind":"choice","prompt":"...","options":[{"id":"a","label":"..."}]},{"id":"note","kind":"text","prompt":"...","options":[]}]}`;

  try {
    const text = await completeAzureJsonPrompt({
      deploymentName: params.deploymentName,
      userPrompt: prompt,
      temperatureForChat: 0.4,
      maxTokens: 900,
    });
    const parsed = surveySchema.parse(parseJson(text));
    return surveyLooksUsable(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export async function buildStuckComment(params: {
  deploymentName: string | null;
  concept: string;
  wrongs: StuckWrong[];
  answers: StuckAnswer[];
}): Promise<StuckComment> {
  const fallback = fallbackStuckComment({
    concept: params.concept,
    answers: params.answers,
  });
  if (!params.deploymentName || !hasAzureOpenAiConfig()) return fallback;

  const answers = params.answers
    .slice(0, 4)
    .map((item) => `- ${clip(item.question, 80)} → ${clip(item.answer, 240)}`)
    .join("\n");

  const prompt = `한국 중고등 수학 학생에게, 같은 개념을 반복해서 틀린 이유를 말합니다.
개념: ${params.concept}

틀린 문제:
${wrongLines(params.wrongs)}

학생 응답:
${answers || "(없음)"}

규칙:
- cause: 여러 번 틀린 공통 이유. 학생 글이 있으면 그 말을 반영. 1~2문장.
- remedy: 그 지점만 고치는 다음 한 걸음. 강의처럼 길지 않게 1문장.
- 점수, 등급, 성격 평가는 넣지 마세요.
- 학생에게 바로 건네는 말투.
- JSON만 반환: {"cause":"...","remedy":"..."}`;

  try {
    const text = await completeAzureJsonPrompt({
      deploymentName: params.deploymentName,
      userPrompt: prompt,
      temperatureForChat: 0.3,
      maxTokens: 700,
    });
    return commentSchema.parse(parseJson(text));
  } catch {
    return fallback;
  }
}

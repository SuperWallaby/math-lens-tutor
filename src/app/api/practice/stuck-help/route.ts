import { NextResponse } from "next/server";

import { parseAnalyzeQualityMode } from "@/lib/analyze-mode";
import { resolveAzureDeploymentName } from "@/lib/azure";
import { authErrorResponse, resolveActorUserId } from "@/lib/request";
import { studyLog } from "@/lib/server-log";
import {
  buildStuckComment,
  buildStuckSurvey,
  type StuckAnswer,
  type StuckWrong,
} from "@/lib/stuck-help";

export const runtime = "nodejs";
export const maxDuration = 60;

function readWrongs(value: unknown): StuckWrong[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    return [
      {
        title: String(row.title ?? "").slice(0, 120),
        prompt: String(row.prompt ?? "").slice(0, 400),
        studentAnswer: String(row.studentAnswer ?? "").slice(0, 120),
        feedback: String(row.feedback ?? "").slice(0, 240),
      },
    ];
  });
}

function readAnswers(value: unknown): StuckAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const question = String(row.question ?? "").trim().slice(0, 140);
    const answer = String(row.answer ?? "").trim().slice(0, 400);
    if (!question || !answer) return [];
    return [{ question, answer }];
  });
}

export async function POST(request: Request) {
  try {
    await resolveActorUserId(request, { write: true });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: "도움 받기를 불러오지 못했습니다." },
      { status: 500 },
    );
  }

  try {
    const body = (await request.json()) as Record<string, unknown>;
    const action = String(body.action ?? "").trim();
    const concept = String(body.concept ?? "").trim().slice(0, 40);
    const qualityMode = parseAnalyzeQualityMode(body.qualityMode as string | null);
    const deploymentName =
      String(body.textDeploymentName ?? "").trim() ||
      resolveAzureDeploymentName(qualityMode);
    const wrongs = readWrongs(body.wrongs);

    if (!concept) {
      return NextResponse.json({ error: "개념이 필요합니다." }, { status: 400 });
    }
    if (wrongs.length < 2) {
      return NextResponse.json(
        { error: "같은 유형을 두 번 이상 틀린 뒤에 도움 받기가 열립니다." },
        { status: 400 },
      );
    }

    studyLog("practice:stuck-help", action || "unknown", { concept });

    if (action === "survey") {
      const survey = await buildStuckSurvey({
        deploymentName,
        concept,
        wrongs,
      });
      return NextResponse.json(survey);
    }

    if (action === "comment") {
      const comment = await buildStuckComment({
        deploymentName,
        concept,
        wrongs,
        answers: readAnswers(body.answers),
      });
      return NextResponse.json(comment);
    }

    return NextResponse.json({ error: "action이 필요합니다." }, { status: 400 });
  } catch (error) {
    studyLog("practice:stuck-help", "failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: "원인과 해법을 만들지 못했습니다." },
      { status: 500 },
    );
  }
}

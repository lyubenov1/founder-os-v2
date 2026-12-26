import { chatApi } from "../../../../../src/chat/live";

export const dynamic = "force-dynamic";
export const POST = chatApi.startTurn;
export const GET = chatApi.forecastTurn;

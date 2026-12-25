import { chatApi } from "../../../src/chat/live";

export const dynamic = "force-dynamic";
export const GET = chatApi.listConversations;
export const POST = chatApi.createConversation;

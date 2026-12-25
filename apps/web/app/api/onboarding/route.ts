import { localWebConfig } from "@founderos/security";
import { webOwnerStore } from "../../../src/live-auth";
import { createOnboardingRoute } from "../../../src/onboarding-route";

export const PUT = createOnboardingRoute(localWebConfig(), webOwnerStore);

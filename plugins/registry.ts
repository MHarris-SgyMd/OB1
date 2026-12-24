// Every plugin in the tree (SMD-2310), imported by name. The server reads this
// list and OB1_PLUGINS picks from it (server-portable/core/plugins.ts): a plugin is
// code that runs in the brain's process, so the set it may run is fixed when
// the image is built, never loaded by a name the environment gives. A new
// plugin adds its import and its entry here.

import type { PluginManifest } from "../server-portable/plugin-sdk.ts";
import adaptiveCapture from "./adaptive-capture/index.ts";
import agentMemory from "./agent-memory/index.ts";
import example from "./example/index.ts";
import familyCalendar from "./family-calendar/index.ts";
import homeMaintenance from "./home-maintenance/index.ts";
import householdKnowledge from "./household-knowledge/index.ts";
import jobHunt from "./job-hunt/index.ts";
import mealPlanning from "./meal-planning/index.ts";
import professionalCrm from "./professional-crm/index.ts";
import readwise from "./readwise/index.ts";
import smartIngest from "./smart-ingest/index.ts";

export const PLUGINS: readonly PluginManifest[] = [adaptiveCapture, agentMemory, example, familyCalendar, homeMaintenance, householdKnowledge, jobHunt, mealPlanning, professionalCrm, readwise, smartIngest];

import type { ModelConfig, PantheonConfig, RoutingConfig } from "@pantheon/shared";
import { loadConfig, saveConfig, saveDefaultModel } from "../config/loader.js";

export class ModelRegistry {
    private config: PantheonConfig;

    /** @param projectDir apply this project's own model choices (see loadConfig) */
    constructor(projectDir?: string) {
        this.config = loadConfig(projectDir);
    }

    list(): ModelConfig[] {
        return this.config.models;
    }

    get(id: string): ModelConfig | undefined {
        return this.config.models.find((m) => m.id === id);
    }

    getDefault(): ModelConfig | undefined {
        const defaultId = this.config.defaultModel;
        return defaultId ? this.get(defaultId) : this.config.models[0];
    }

    add(model: ModelConfig): void {
        if (this.get(model.id)) {
            throw new Error(`Model "${model.id}" already exists.`);
        }
        this.config.models.push(model);
        saveConfig(this.config);
    }

    remove(id: string): void {
        const exists = this.get(id);
        if (!exists) throw new Error(`Model "${id}" not found.`);
        this.config.models = this.config.models.filter((m) => m.id !== id);
        saveConfig(this.config);
    }

    setDefault(id: string): void {
        if (!this.get(id)) throw new Error(`Model "${id}" not found.`);
        saveDefaultModel(id);
        this.config.defaultModel = id;
    }

    getGatewayConfig() {
        return this.config.gateway;
    }

    getRoutingConfig(): RoutingConfig {
        return this.config.routing;
    }

    /**
     * Returns the model ID configured for the 'complex' routing tier —
     * the most capable model in the registry. Used by agentic chat to
     * prefer the smart model for reliable tool calling.
     */
    getSmartModelId(): string | undefined {
        return this.config.routing.tiers.complex;
    }

}
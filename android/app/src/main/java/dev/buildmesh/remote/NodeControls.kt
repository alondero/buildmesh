package dev.buildmesh.remote

import kotlinx.serialization.json.JsonObject

fun providerForNode(node: JsonObject, providers: List<JsonObject>): JsonObject? {
    val configuration = node.objectAt("launch_configuration")
    val harness = configuration?.objectAt("resolved")?.objectAt("harness")
    val ids = listOf(
        node.text("provider"),
        configuration?.text("spawn_option_id").orEmpty(),
        configuration?.text("id").orEmpty(),
        harness?.text("id").orEmpty(),
        harness?.text("harness").orEmpty(),
    ).filter { it.isNotEmpty() }
    for (id in ids) {
        providers.firstOrNull { it.text("id") == id }?.let { return it }
    }
    for (id in ids) {
        providers.firstOrNull { it.text("harness_id") == id && it.objectAt("configuration") == null }?.let { return it }
    }
    return null
}

fun supportsResumeForNode(node: JsonObject, providers: List<JsonObject>): Boolean =
    providerForNode(node, providers)?.objectAt("capabilities")?.flag("supports_resume") == true

fun canRestartNode(node: JsonObject, providers: List<JsonObject>): Boolean =
    node.text("status") == "error" && supportsResumeForNode(node, providers)

fun canResumeNode(node: JsonObject, providers: List<JsonObject>): Boolean =
    node.text("status") == "suspended" &&
        node.text("cli_session_id").trim().isNotEmpty() &&
        supportsResumeForNode(node, providers)

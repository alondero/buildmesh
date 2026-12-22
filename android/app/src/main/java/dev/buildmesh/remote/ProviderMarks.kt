package dev.buildmesh.remote

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.graphics.toColorInt
import kotlinx.serialization.json.JsonObject

private val marksById: Map<String, ProviderMark> =
    ProviderMarkTable.entries.flatMap { mark -> mark.ids.map { it to mark } }.toMap()

private val platformSuffix = Regex("^(.+?)-(?:wsl(?:-[0-9a-f]+)?|windows)$")

fun providerMark(providerId: String, brandId: String): ProviderMark? {
    marksById[brandId]?.let { return it }
    val id = providerId.substringAfter(':')
    return marksById[id] ?: platformSuffix.find(id)?.let { marksById[it.groupValues[1]] }
}

fun nodeProvider(node: JsonObject, providers: List<JsonObject>): JsonObject? {
    val launch = node.objectAt("launch_configuration")?.text("id").orEmpty().ifEmpty { node.text("provider") }
    return providers.firstOrNull { it.text("id") == launch }
}

fun nodeProviderLabel(node: JsonObject, providers: List<JsonObject>): String =
    node.objectAt("launch_configuration")?.text("name").orEmpty()
        .ifEmpty { nodeProvider(node, providers)?.text("label").orEmpty() }
        .ifEmpty { node.text("provider") }

@Composable
fun ProviderMarkChip(node: JsonObject, providers: List<JsonObject>, modifier: Modifier = Modifier) {
    val providerId = node.text("provider")
    if (providerId.isEmpty()) return
    val provider = nodeProvider(node, providers)
    val label = nodeProviderLabel(node, providers)
    val mark = providerMark(providerId, provider?.text("brand_id").orEmpty())
    val chip = provider?.text("color")?.let { runCatching { Color(it.toColorInt()) }.getOrNull() }
        ?: mark?.let { Color(it.chip) } ?: Color(0xff555555)
    Box(
        modifier.size(28.dp).background(chip, RoundedCornerShape(6.dp)).testTag("provider-mark")
            .clearAndSetSemantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        if (mark != null) Image(painterResource(mark.drawable), contentDescription = null, modifier = Modifier.size(16.dp))
        else Text(
            provider?.text("icon").orEmpty().ifEmpty { label.take(1).uppercase() },
            color = Color.White,
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold),
            fontSize = with(LocalDensity.current) { 12.dp.toSp() },
            maxLines = 1,
        )
    }
}

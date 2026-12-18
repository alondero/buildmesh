package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject

/** The nodes this deck is about: every open agent blocked on a person. */
fun waitingForInput(nodes: List<JsonObject>): List<JsonObject> =
    nodes.filter { nodeInputRequest(it) != null }.sortedBy { it.number("id") }

@Composable
fun AttentionDeck(
    nodes: List<JsonObject>,
    meshes: List<JsonObject>,
    busy: Boolean,
    openNode: (Long) -> Unit,
    onChoose: (nodeId: Long, choice: String) -> Unit,
    answer: (nodeId: Long, sequence: String, onDone: (accepted: Boolean) -> Unit) -> Boolean,
) {
    val waiting = waitingForInput(nodes)
    if (waiting.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Waiting for input", style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.Medium, color = MeshColors.amber)
        waiting.forEach { node -> AttentionCard(node, meshes, busy, openNode, onChoose, answer) }
    }
}

@Composable
private fun AttentionCard(
    node: JsonObject,
    meshes: List<JsonObject>,
    busy: Boolean,
    openNode: (Long) -> Unit,
    onChoose: (nodeId: Long, choice: String) -> Unit,
    answer: (nodeId: Long, sequence: String, onDone: (accepted: Boolean) -> Unit) -> Boolean,
) {
    val request = nodeInputRequest(node) ?: return
    val id = node.number("id")
    val mesh = meshes.firstOrNull { it.number("id") == node.number("mesh_id") }
    // The same reply state the terminal's own band uses, so the two surfaces
    // cannot drift apart on the labels, the keystrokes or the moment a control
    // retires.
    val reply = rememberInputReply(request, id, busy, answer)
    val pending = reply.pending
    val accepted = reply.accepted
    val blocked = reply.blocked
    Card(
        onClick = { openNode(id) },
        colors = CardDefaults.cardColors(containerColor = MeshColors.card),
        border = BorderStroke(1.dp, MeshColors.attentionRing),
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                WorkStatusGlyph(node, null)
                Column(Modifier.weight(1f)) {
                    Text(node.text("name"), style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(nodeLabel(node), style = MaterialTheme.typography.bodySmall, color = MeshColors.amber)
                }
            }
            Text(
                listOf(mesh?.text("name").orEmpty().ifEmpty { "Unknown mesh" }, node.text("branch"))
                    .filter { it.isNotEmpty() }.joinToString(" · "),
                style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            Text(
                request.message.ifEmpty { "Waiting for the agent's prompt…" },
                style = MaterialTheme.typography.bodySmall, color = MeshColors.amber,
                maxLines = 3, overflow = TextOverflow.Ellipsis,
            )
            request.choices.forEach { choice ->
                OutlinedButton(
                    onClick = { onChoose(id, choice) },
                    shape = MaterialTheme.shapes.small,
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MeshColors.text),
                    border = BorderStroke(1.dp, MeshColors.borderStrong),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
                ) { Text(choice) }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (request.isPermission) {
                    ReplyChip(
                        label = when {
                            accepted == "allow" -> request.approvedLabel
                            pending == "allow" -> "Sending…"
                            else -> request.approveLabel
                        },
                        content = MeshColors.green, border = MeshColors.approveBorder,
                        enabled = !blocked, modifier = Modifier.weight(1f),
                    ) { reply.reply(ALLOW_SEQUENCE, "allow") }
                    ReplyChip(
                        label = when {
                            accepted == "deny" -> request.rejectedLabel
                            pending == "deny" -> "Sending…"
                            else -> request.rejectLabel
                        },
                        content = MeshColors.red, border = MeshColors.rejectBorder,
                        enabled = !blocked, modifier = Modifier.weight(1f),
                    ) { reply.reply(DENY_SEQUENCE, "deny") }
                } else {
                    ReplyChip(
                        label = if (request.mode == "question") "Open to answer" else "Open to respond",
                        content = MeshColors.secondary, border = MeshColors.borderStrong,
                        enabled = true, modifier = Modifier.weight(1f),
                    ) { openNode(id) }
                }
            }
        }
    }
}

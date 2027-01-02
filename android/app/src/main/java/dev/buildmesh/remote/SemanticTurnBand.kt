package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

@Composable
fun SemanticTurnBand(request: NodeInputRequest?, reply: InputReply, modifier: Modifier = Modifier, maxHeight: Dp = Dp.Unspecified,
    onChoose: ((String) -> Unit)? = null, onTerminal: (() -> Unit)? = null) {
    if (request == null) return
    val fontScale = LocalDensity.current.fontScale
    var stacked by remember(request.key, fontScale) { mutableStateOf(request.choices.isNotEmpty()) }
    val scroll = remember(request.key) { ScrollState(0) }
    Column(modifier.fillMaxWidth().heightIn(max = maxHeight).testTag("semantic-turn-band")) {
        Column(
            Modifier
                .weight(1f, fill = false)
                .fillMaxWidth()
                .background(MeshColors.amber.copy(alpha = 0.15f))
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                Modifier.weight(1f, fill = false),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(
                    Modifier.weight(1f).verticalScroll(scroll).testTag("semantic-turn-request"),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        request.message.ifEmpty { "Waiting for the agent's prompt…" },
                        style = MaterialTheme.typography.bodySmall,
                        color = MeshColors.text,
                        onTextLayout = { if (request.isPermission && it.lineCount > 2) stacked = true },
                    )
                    // The answers the harness enumerated, as text: a tap here cannot
                    // be verified to select the option in the agent's own prompt.
                    if (onChoose != null && request.choices.isNotEmpty()) {
                        request.choices.forEach { choice ->
                            OutlinedButton(
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = MeshColors.text), shape = MaterialTheme.shapes.small,
                                border = BorderStroke(1.dp, MeshColors.borderStrong),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                                onClick = { onChoose(choice) },
                                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                            ) { Text(choice, Modifier.fillMaxWidth()) }
                        }
                        Text("Tap an answer to fill the message box, then press Send.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                    } else request.choices.forEach { choice ->
                        Text("• $choice", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                    }
                }
                if (request.isPermission && !stacked) ApprovalPair(request, reply)
            }
            if (scroll.canScrollForward) {
                Text("Scroll to read the rest ↓", style = MaterialTheme.typography.labelMedium, color = MeshColors.amberStrong)
            }
            if (request.isPermission && stacked) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ApprovalPair(request, reply, Modifier.weight(1f))
                }
            }
            if (request.mode == "unknown" && onTerminal != null) {
                OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, onClick = onTerminal) { Text("Open terminal") }
            }
        }
        HorizontalDivider(color = MeshColors.amber.copy(alpha = 0.35f), thickness = 1.dp)
    }
}

@Composable
internal fun ApprovalPair(request: NodeInputRequest, reply: InputReply, modifier: Modifier = Modifier) {
    ReplyChip(
        label = when {
            reply.accepted == "allow" -> request.approvedLabel
            reply.pending == "allow" -> "Sending…"
            else -> request.approveLabel
        },
        content = MeshColors.greenStrong, border = MeshColors.approveBorder,
        enabled = !reply.blocked, modifier = modifier,
    ) { reply.reply(ALLOW_SEQUENCE, "allow") }
    ReplyChip(
        label = when {
            reply.accepted == "deny" -> request.rejectedLabel
            reply.pending == "deny" -> "Sending…"
            else -> request.rejectLabel
        },
        content = MeshColors.redStrong, border = MeshColors.rejectBorder,
        enabled = !reply.blocked, modifier = modifier,
    ) { reply.reply(DENY_SEQUENCE, "deny") }
}

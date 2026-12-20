package dev.buildmesh.remote

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonObject

@Composable
fun CenterNote(message: String, modifier: Modifier = Modifier) {
    CenterNoteBody(title = null, message = message, modifier = modifier)
}

@Composable
fun CenterNote(title: String, message: String, modifier: Modifier = Modifier) {
    CenterNoteBody(title = title, message = message, modifier = modifier)
}

@Composable
private fun CenterNoteBody(title: String?, message: String, modifier: Modifier = Modifier) {
    Column(
        modifier.fillMaxWidth().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (title != null) {
            Text(
                title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = MeshColors.text,
                textAlign = TextAlign.Center,
            )
        }
        Text(
            message,
            style = MaterialTheme.typography.bodyMedium,
            color = MeshColors.secondary,
            textAlign = TextAlign.Center,
            modifier = Modifier.widthIn(max = 300.dp),
        )
    }
}

@Composable
fun SectionHeading(
    title: String,
    modifier: Modifier = Modifier,
    color: Color? = null,
    swatch: Color? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Row(
        modifier.fillMaxWidth().heightIn(min = 44.dp).padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (swatch != null) {
            Box(Modifier.width(4.dp).height(16.dp).clip(RoundedCornerShape(2.dp)).background(swatch))
        }
        Text(
            title,
            style = if (swatch != null) {
                MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold)
            } else {
                MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold, letterSpacing = 0.05.em)
            },
            color = color ?: MeshColors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        actions()
    }
}

enum class HomeFilter(val label: String) {
    NeedYou("Need you"),
    Running("Running"),
    All("All"),
}

@Composable
fun SummaryStrip(
    attentionCount: Int,
    runningCount: Int,
    totalCount: Int,
    filter: HomeFilter,
    onFilterChange: (HomeFilter) -> Unit,
    modifier: Modifier = Modifier,
) {
    val segments = listOf(
        Triple(HomeFilter.NeedYou, attentionCount, "Need you"),
        Triple(HomeFilter.Running, runningCount, "Running"),
        Triple(HomeFilter.All, totalCount, "All"),
    )
    val shape = MaterialTheme.shapes.medium
    Row(
        modifier.fillMaxWidth().height(IntrinsicSize.Min).clip(shape)
            .background(MeshColors.surface).border(1.dp, MeshColors.borderDefault, shape),
    ) {
        segments.forEachIndexed { index, (value, count, label) ->
            if (index > 0) VerticalDivider(color = MeshColors.borderDefault, modifier = Modifier.fillMaxHeight())
            val selected = filter == value
            Box(
                Modifier.weight(1f).heightIn(min = 48.dp)
                    .selectable(selected = selected, role = Role.Tab, onClick = { onFilterChange(if (selected) HomeFilter.All else value) }),
            ) {
                Row(
                    Modifier.align(Alignment.Center),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        "$count",
                        style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = if (value == HomeFilter.NeedYou && count > 0) MeshColors.amber else MeshColors.text,
                    )
                    Text(label, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                }
                if (selected) {
                    Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(2.dp).background(MeshColors.accent))
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MeshActionsSheet(
    mesh: JsonObject,
    onDismiss: () -> Unit,
    onNewBlankNode: (() -> Unit)? = null,
    onOpenChannel: (() -> Unit)? = null,
    onOpenPulls: (() -> Unit)? = null,
    onOpenIssues: (() -> Unit)? = null,
    onOpenArchive: (() -> Unit)? = null,
) {
    val name = mesh.text("name")
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Text(
            name,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold, letterSpacing = 0.05.em),
            color = MeshColors.secondary,
            modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
        )
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (onNewBlankNode != null) SheetAction("New blank node", "Start a terminal without a prompt", onNewBlankNode)
            if (onOpenChannel != null) SheetAction("Channel", "Chat with this mesh", onOpenChannel)
            if (onOpenPulls != null) SheetAction("Pull requests", "See open PR status", onOpenPulls)
            if (onOpenArchive != null) SheetAction("Archive", "Resume an existing CLI session", onOpenArchive)
            if (onOpenIssues != null) SheetAction("GitHub Issues", "Spawn an agent prefilled with an issue", onOpenIssues)
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun SheetAction(label: String, hint: String, onClick: () -> Unit) {
    Card(
        onClick = onClick,
        colors = CardDefaults.cardColors(containerColor = MeshColors.card),
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(label, style = MaterialTheme.typography.titleSmall, color = MeshColors.text)
            Text(hint, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
        }
    }
}

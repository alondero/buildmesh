package dev.buildmesh.remote

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

internal const val TERMINAL_COPY_LINES = 1_000

class TerminalTools {
    var readText: ((onText: (String) -> Unit) -> Unit)? by mutableStateOf(null)
    var reconnect: (() -> Unit)? by mutableStateOf(null)
}

@Composable
fun TerminalMenu(tools: TerminalTools) {
    var open by remember { mutableStateOf(false) }
    var copying by remember { mutableStateOf<String?>(null) }
    val settings = LocalDisplaySettings.current
    val apply = LocalDisplaySettingsController.current
    Box {
        IconButton(onClick = { open = true }) { Icon(Icons.Default.MoreVert, "Terminal options") }
        DropdownMenu(open, onDismissRequest = { open = false }, containerColor = MeshColors.overlay) {
            DropdownMenuItem(text = { Text("Copy text…") }, enabled = tools.readText != null, onClick = {
                open = false
                tools.readText?.invoke { copying = it }
            })
            Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Text size ${settings.terminalTextSize}", style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f))
                fun step(by: Int) = apply(settings.copy(terminalTextSize = settings.terminalTextSize + by))
                IconButton(onClick = { step(-1) }, enabled = settings.terminalTextSize > TERMINAL_TEXT_MIN) { Icon(Icons.Default.Remove, "Smaller terminal text") }
                IconButton(onClick = { step(1) }, enabled = settings.terminalTextSize < TERMINAL_TEXT_MAX) { Icon(Icons.Default.Add, "Larger terminal text") }
            }
            DropdownMenuItem(text = { Text("Reconnect") }, enabled = tools.reconnect != null, onClick = {
                open = false
                tools.reconnect?.invoke()
            })
        }
    }
    copying?.let { TerminalCopySheet(it) { copying = null } }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TerminalCopySheet(text: String, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val scroll = rememberScrollState()
    LaunchedEffect(scroll.maxValue) { scroll.scrollTo(scroll.maxValue) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Copy text", style = MaterialTheme.typography.titleMedium)
                Text("Press and hold to select. Shows the newest $TERMINAL_COPY_LINES lines.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
            }
            MeshTextButton(enabled = text.isNotEmpty(), onClick = { copyText(context, "Terminal", text); onDismiss() }) { Text("Copy all") }
        }
        if (text.isEmpty()) CenterNote("The terminal has no text yet.")
        else SelectionContainer(Modifier.weight(1f, fill = false).verticalScroll(scroll)) {
            Text(text, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                modifier = Modifier.fillMaxWidth().padding(16.dp))
        }
    }
}

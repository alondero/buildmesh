package dev.buildmesh.remote

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import kotlinx.serialization.json.JsonObject

@Composable
fun PromptsScreen(
    api: BuildmeshApi,
    state: RemoteState,
    vm: BuildmeshViewModel,
    meshId: Long,
    selectMesh: (Long) -> Unit,
    customise: (String) -> Unit,
    openNode: (Long) -> Unit,
) {
    val refresh = remember { ListingRefresh() }
    var saved by remember(api) { mutableStateOf<List<SavedPrompt>?>(null) }
    val load by rememberRemote(api, "/api/prompts", vm, refresh.reload, onRead = { refresh.settle() }) { body ->
        readSavedPrompts(body).also { saved = it }
    }
    var query by rememberSaveable(state.draftNamespace) { mutableStateOf("") }
    var expanded by rememberSaveable(state.draftNamespace) { mutableStateOf("") }
    var editing by rememberSaveable(state.draftNamespace, stateSaver = PromptEdit.Saver) { mutableStateOf(null) }
    var deleting by remember(state.draftNamespace) { mutableStateOf<SavedPrompt?>(null) }
    var replacing by remember(state.draftNamespace) { mutableStateOf<String?>(null) }
    val mesh = state.meshes.firstOrNull { it.number("id") == meshId }
    LaunchedEffect(state.meshes) { if (mesh == null && state.meshes.isNotEmpty()) selectMesh(state.meshes.first().number("id")) }
    val options = launchOptions(state.providers, needsPrompt = true, includeUnavailable = true)
    val defaultName = meshDefaultName(mesh, state.providers)
    val libraryReady = !state.busy && saved != null

    StartedAgentEffect(vm, openNode)
    fun start(prompt: SavedPrompt, option: JsonObject?) {
        vm.action { client -> startAgent(client, vm, meshId, option, prompt.body) }
    }

    val groups = listOf("Your prompts" to searchPrompts(saved.orEmpty(), query), "Built-in prompts" to searchPrompts(BUILT_IN_PROMPTS, query))
    PullToRefreshList(refresh, Modifier.fillMaxSize()) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            item(key = "search") {
                SearchField(query, { query = it }, label = "Search prompts", modifier = Modifier.fillMaxWidth())
            }
            item(key = "target") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Selector("Spawn in", state.meshes.map { it.number("id") to it.text("name") }, meshId, selectMesh, enabled = !state.busy)
                    if (options.isEmpty()) Text("No agent that takes a prompt is available. Configure an agent harness on the desktop.", color = MeshColors.amberStrong)
                    OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, enabled = libraryReady,
                        onClick = { editing = PromptEdit.new() }, modifier = Modifier.fillMaxWidth()) {
                        Icon(Icons.Default.Add, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("New prompt")
                    }
                }
            }
            if (saved == null || load.error.isNotEmpty()) item(key = "load") { LoadNotice(load) { refresh.request() } }
            if (saved?.isEmpty() == true && query.isBlank()) item(key = "empty") {
                Text("Save your own with New prompt, or start from a built-in below.", color = MeshColors.secondary)
            }
            groups.filter { it.second.isNotEmpty() }.forEach { (title, prompts) ->
                item(key = title) { SectionHeading(title, inset = false) }
                items(prompts, key = { it.id }) { prompt ->
                    PromptCard(
                        prompt, custom = title == "Your prompts", open = expanded == prompt.id,
                        busy = state.busy, libraryReady = libraryReady,
                        onToggle = { expanded = if (expanded == prompt.id) "" else prompt.id },
                        onCustomise = {
                            val draft = vm.draft("capture")
                            if (draft.isBlank() || draft == prompt.body) customise(prompt.body) else replacing = prompt.body
                        },
                        onEdit = { editing = PromptEdit.edit(prompt) },
                        onDuplicate = { editing = PromptEdit.duplicate(prompt) },
                        onDelete = { deleting = prompt },
                    ) {
                        SpawnSplitButton(defaultName, options, "“${prompt.name}”", !state.busy && mesh != null && options.isNotEmpty(),
                            { start(prompt, null) }, { start(prompt, it) })
                    }
                }
            }
            if (saved != null && groups.all { it.second.isEmpty() }) item(key = "no-match") {
                CenterNote("No matches", "No prompts match your search.")
            }
        }
    }
    editing?.let { edit ->
        PromptEditorDialog(edit, vm, state.busy, onClose = { editing = null }, onSaved = { prompt ->
            saved = saved?.let { rows ->
                if (rows.any { it.id == prompt.id }) rows.map { if (it.id == prompt.id) prompt else it } else rows + prompt
            }
            query = ""
            expanded = prompt.id
            editing = null
            refresh.request()
        })
    }
    deleting?.let { prompt ->
        AlertDialog(
            onDismissRequest = { if (!state.busy) deleting = null },
            title = { Text("Delete prompt?") },
            text = {
                Text("Delete “${prompt.name}” from your library? It is removed from the desktop too.")
            },
            confirmButton = {
                MeshTextButton(enabled = !state.busy, onClick = {
                    deleting = null
                    vm.action(onFailed = { refresh.request() }) { client ->
                        deletePrompt(client, prompt.id)
                        saved = saved?.filterNot { it.id == prompt.id }
                        refresh.request()
                    }
                }) { Text("Delete prompt", color = MeshColors.redStrong) }
            },
            dismissButton = { MeshTextButton(quiet = true, enabled = !state.busy, onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
    replacing?.let { body ->
        AlertDialog(
            onDismissRequest = { replacing = null },
            title = { Text("Replace your draft?") },
            text = { Text("Capture already holds an unsent prompt.") },
            confirmButton = { MeshTextButton(onClick = { replacing = null; customise(body) }) { Text("Replace draft") } },
            dismissButton = { MeshTextButton(quiet = true, onClick = { replacing = null }) { Text("Keep draft") } },
        )
    }
}

@Composable
private fun PromptCard(
    prompt: SavedPrompt, custom: Boolean, open: Boolean, busy: Boolean, libraryReady: Boolean,
    onToggle: () -> Unit, onCustomise: () -> Unit, onEdit: () -> Unit, onDuplicate: () -> Unit, onDelete: () -> Unit,
    spawn: @Composable () -> Unit,
) {
    val context = LocalContext.current
    var menuOpen by remember { mutableStateOf(false) }
    Card(onClick = onToggle, colors = CardDefaults.cardColors(containerColor = MeshColors.card)) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(prompt.name, style = MaterialTheme.typography.titleMedium, maxLines = if (open) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
            Text(prompt.body, style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary,
                maxLines = if (open) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) {
                    if (fitsLaunch(prompt.body)) spawn()
                    else Text("Too long to start from the phone. Start it from the desktop.", color = MeshColors.amberStrong)
                }
                Box {
                    IconButton(enabled = !busy, onClick = { menuOpen = true }, modifier = Modifier.size(48.dp)) {
                        Icon(Icons.Default.MoreVert, "Actions for ${prompt.name}", tint = MeshColors.secondary)
                    }
                    DropdownMenu(menuOpen, onDismissRequest = { menuOpen = false }, containerColor = MeshColors.overlay) {
                        @Composable
                        fun action(label: String, enabled: Boolean = true, run: () -> Unit) = DropdownMenuItem(
                            text = { Text(label) }, enabled = enabled, onClick = { menuOpen = false; run() })
                        action("Customise in Capture", run = onCustomise)
                        action("Copy prompt") {
                            context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText(prompt.name, prompt.body))
                        }
                        if (custom) action("Edit saved prompt", libraryReady, onEdit)
                        action("Duplicate", libraryReady, onDuplicate)
                        if (custom) action("Delete prompt", libraryReady, onDelete)
                    }
                }
            }
        }
    }
}

@Composable
fun PromptEditorDialog(edit: PromptEdit, vm: BuildmeshViewModel, busy: Boolean, onClose: () -> Unit, onSaved: (SavedPrompt) -> Unit) {
    var name by rememberSaveable { mutableStateOf(edit.name) }
    var body by rememberSaveable { mutableStateOf(edit.body) }
    var unsettled by rememberSaveable { mutableStateOf("") }
    val result = vm.promptSave?.takeIf { it.token == edit.token }
    val error = result?.error.orEmpty()
    LaunchedEffect(result) {
        if (result?.refused == true) unsettled = ""
        result?.saved?.let { vm.clearPromptSave(); onSaved(it) }
    }
    var discarding by rememberSaveable { mutableStateOf(false) }
    val dirty = name != edit.name || body != edit.body
    fun close() { if (busy) return; if (dirty) discarding = true else onClose() }
    if (discarding) {
        AlertDialog(
            onDismissRequest = { discarding = false },
            title = { Text("Discard changes?") },
            text = { Text("This prompt has not been saved.") },
            confirmButton = { MeshTextButton(onClick = onClose) { Text("Discard", color = MeshColors.redStrong) } },
            dismissButton = { MeshTextButton(quiet = true, onClick = { discarding = false }) { Text("Keep editing") } },
        )
        return
    }
    val problem = promptProblem(name, body)
    AlertDialog(
        onDismissRequest = ::close,
        properties = DialogProperties(dismissOnClickOutside = false),
        title = { Text(edit.title) },
        text = {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(colors = buildmeshTextFieldColors(), enabled = !busy, value = name, onValueChange = { name = it },
                    label = { Text("Title") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(colors = buildmeshTextFieldColors(), enabled = !busy, value = body, onValueChange = { body = it },
                    label = { Text("Prompt") }, minLines = 5, maxLines = 10, modifier = Modifier.fillMaxWidth())
                Text("Saved on the desktop and available in every Mesh. Text is sent as written.",
                    style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                problem?.let { Text(it, color = MeshColors.amberStrong) }
                if (error.isNotEmpty()) Text(error, color = MeshColors.redStrong)
            }
        },
        confirmButton = {
            MeshTextButton(enabled = !busy && name.isNotBlank() && body.isNotBlank() && problem == null, onClick = {
                val attempt = savePromptBody(edit.id, name, body).toString()
                val retry = unsettled == attempt
                unsettled = attempt
                vm.savePromptEdit(edit, name, body, retry)
            }) { Text(if (busy) "Saving…" else if (edit.id != null) "Save changes" else "Save prompt") }
        },
        dismissButton = { MeshTextButton(quiet = true, enabled = !busy, onClick = ::close) { Text("Cancel") } },
    )
}

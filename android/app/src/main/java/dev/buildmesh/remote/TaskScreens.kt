package dev.buildmesh.remote

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.buildmesh.remote.wire.NodeCircuitRun
import kotlinx.serialization.json.*

private val NodeColumnsMinWidth = 640.dp
private val NodeMaxWidth = 1100.dp

@Composable
fun NodeScreen(node: JsonObject, vm: BuildmeshViewModel, terminal: () -> Unit, changes: () -> Unit, createPr: () -> Unit, circuitTerminal: (Long) -> Unit = { terminal() }, onClosed: () -> Unit = {}) {
    val state by vm.state.collectAsState()
    val id = node.number("id")
    var draft by rememberSaveable(state.draftNamespace, id) { mutableStateOf(vm.draft("reply-$id")) }
    val lifecycle = node.objectAt("lifecycle")?.takeIf { it.text("status") == node.text("status") }
    val requestId = lifecycle?.text("timestamp").orEmpty()
    var answeredRequest by rememberSaveable(state.draftNamespace, id) { mutableStateOf<String?>(null) }
    val choices = nodeInputRequest(node)?.choices.orEmpty()
    val canReply = acceptsReply(node) && !state.busy && (requestId.isEmpty() || answeredRequest != requestId)
    var renaming by rememberSaveable(state.draftNamespace, id) { mutableStateOf(false) }
    var renameValue by rememberSaveable(state.draftNamespace, id) { mutableStateOf(node.text("name")) }
    var confirmingClose by rememberSaveable(state.draftNamespace, id) { mutableStateOf(false) }
    var closeAttempted by rememberSaveable(state.draftNamespace, id) { mutableStateOf(false) }
    val showRestart = canRestartNode(node, state.providers)
    val showResume = canResumeNode(node, state.providers)
    val closeError = if (closeAttempted) state.error else ""
    fun send(sequence: String) {
        vm.action { api ->
            api.sendKeys(id, sequence)
            answeredRequest = requestId.takeIf { it.isNotEmpty() }
            draft = ""; vm.saveDraft("reply-$id", "")
            vm.notice("Reply delivered")
        }
    }
    val waiting = node.text("status") == "awaiting_input"
    val requestText = lifecycle?.text("message")?.takeIf { it.isNotBlank() }
    val turnText = lifecycle?.objectAt("semantic_turn")?.text("description")?.takeIf { it.isNotBlank() && it != lifecycle.text("message") }
    val fits = runCatching { inputBody(draft.trim() + "\r") }.isSuccess
    val uplink = hasUplink(node, state.providers)
    var view by rememberSaveable(state.draftNamespace, id) { mutableStateOf(NodeView.Uplink) }
    val run = state.circuitRuns.firstOrNull { it.node_id == id }
    val runPanel = remember(id, vm) { movableContentOf<NodeCircuitRun, (Long) -> Unit> { shown, open -> CircuitRunPanel(shown, vm, open) } }
    val work: @Composable ColumnScope.() -> Unit = {
        SelectionContainer { Text("${nodeProviderLabel(node, state.providers)} · ${node.text("branch")}", color = MeshColors.secondary) }
        if (node.text("signal_health") in setOf("unavailable", "degraded")) Text("Session observation: ${node.text("signal_health")}. Check the terminal for current activity.", color = MeshColors.amberStrong)
        if (node.text("signal_health") == "unverified") Text("Session observation has not been verified yet.", color = MeshColors.secondary)
        if (waiting && !uplink) {
            SectionHeading("Agent request", color = MeshColors.amberStrong, inset = false)
            requestText?.let { Text(it) }
            turnText?.let { Text(it) }
            if (requestText == null && turnText == null) Text("No request text received yet. Open the terminal to inspect what the agent needs.", color = MeshColors.secondary)
            if (choices.isNotEmpty()) {
                Text("Suggested answers", style = MaterialTheme.typography.labelLarge, color = MeshColors.secondary)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    choices.forEach { choice ->
                        OutlinedButton(
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = MeshColors.text), shape = MaterialTheme.shapes.small,
                            border = BorderStroke(1.dp, MeshColors.borderStrong),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                            enabled = canReply,
                            onClick = {
                                draft = choice
                                vm.saveDraft("reply-$id", choice)
                            },
                            modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
                        ) { Text(choice, Modifier.fillMaxWidth()) }
                    }
                }
                Text("Tap an answer to fill the reply box, then press Send.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
            }
        }
        run?.takeIf { it.needs_you.isNotEmpty() }?.let { runPanel(it, circuitTerminal) }
        if (!uplink) vm.api?.let { NodeGlancePanel(it, id) }
        if (!waiting) {
            requestText?.let { Text(it) }
            turnText?.let { Text(it) }
        }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (!uplink) Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, onClick = terminal, modifier = Modifier.fillMaxWidth()) { Text("Open terminal") }
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, onClick = changes, contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp), modifier = Modifier.weight(1f).fillMaxHeight()) { Text("Review changes", textAlign = TextAlign.Center) }
                OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, onClick = createPr, contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp), modifier = Modifier.weight(1f).fillMaxHeight()) { Text("Create pull request", textAlign = TextAlign.Center) }
            }
            if (node.text("provider") != "terminal") StartReviewButton(id, vm, Modifier.fillMaxWidth())
        }
    }
    val management: @Composable ColumnScope.() -> Unit = {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SectionHeading("Agent controls", inset = false)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small,
                    enabled = !state.busy && !renaming,
                    onClick = {
                        renameValue = node.text("name")
                        vm.dismissError()
                        renaming = true
                    }) { Text("Rename") }
                if (showRestart || showResume) {
                    OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small,
                        enabled = !state.busy,
                        onClick = { vm.restartNode(id) }) { Text(if (showResume) "Resume agent" else "Restart agent") }
                }
                OutlinedButton(
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MeshColors.redStrong),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.error),
                    shape = MaterialTheme.shapes.small,
                    enabled = !state.busy,
                    onClick = {
                        vm.dismissError()
                        closeAttempted = false
                        confirmingClose = true
                    },
                ) { Text("Close") }
            }
            if (renaming) {
                OutlinedTextField(colors = buildmeshTextFieldColors(), enabled = !state.busy, singleLine = true,
                    value = renameValue, onValueChange = { renameValue = it },
                    label = { Text("Agent name") }, modifier = Modifier.fillMaxWidth())
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = !state.busy,
                        onClick = { vm.renameNode(id, renameValue) { renaming = false } },
                        modifier = Modifier.weight(1f)) { Text("Save name") }
                    OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, enabled = !state.busy,
                        onClick = { renaming = false; vm.dismissError() },
                        modifier = Modifier.weight(1f)) { Text("Cancel") }
                }
            }
        }
        run?.takeIf { it.needs_you.isEmpty() }?.let { runPanel(it, circuitTerminal) }
        vm.api?.let { PullRequestsPanel(it, node.number("mesh_id"), vm, id) }
    }
    Column(Modifier.fillMaxSize().imePadding(), horizontalAlignment = Alignment.CenterHorizontally) {
        if (uplink) NodeViewBar(view, { view = it }, terminal)
        if (uplink && view == NodeView.Uplink) UplinkPane(node, vm, terminal, changes, Modifier.weight(1f))
        else BoxWithConstraints(Modifier.weight(1f).widthIn(max = NodeMaxWidth).fillMaxWidth()) {
            val spacing = Arrangement.spacedBy(16.dp)
            ColumnPair(beside = maxWidth >= NodeColumnsMinWidth, columnGap = 24.dp, rowGap = 16.dp,
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp)) {
                Column(Modifier.fillMaxWidth(), verticalArrangement = spacing, content = work)
                Column(Modifier.fillMaxWidth(), verticalArrangement = spacing, content = management)
            }
        }
        if (!uplink) Surface(color = MeshColors.surface, tonalElevation = 0.dp, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                HorizontalDivider(color = MeshColors.borderStrong)
                Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (!fits) Text("Reply is too long. Use the terminal for longer text.", color = MeshColors.amberStrong)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                        OutlinedTextField(
                            colors = buildmeshTextFieldColors(), enabled = !state.busy && canReply,
                            value = draft, onValueChange = { draft = it; vm.saveDraft("reply-$id", it) },
                            label = { Text(if (canReply) "Your reply" else replyUnavailableText(node, state.providers)) },
                            placeholder = { Text("Tell the agent what to do next…") },
                            modifier = Modifier.weight(1f), minLines = 1, maxLines = 4,
                        )
                        Button(
                            colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small,
                            enabled = canReply && fits && draft.isNotBlank(),
                            onClick = { send(draft.trim() + "\r") },
                            modifier = Modifier.heightIn(min = 48.dp),
                        ) { Text("Send reply") }
                    }
                }
            }
        }
    }
    if (confirmingClose) {
        MeshAlertDialog(
            onDismissRequest = { if (!state.busy) confirmingClose = false },
            title = { Text("Close ${node.text("name")}?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Stop this agent and remove it from Work? Its worktree and files will be kept.")
                    if (closeError.isNotEmpty()) Text(closeError, color = MeshColors.redStrong)
                }
            },
            confirmButton = {
                MeshTextButton(enabled = !state.busy, onClick = {
                    closeAttempted = true
                    vm.closeNode(id) { confirmingClose = false; onClosed() }
                }) { Text(if (state.busy && closeAttempted) "Closing…" else "Close agent", color = MeshColors.redStrong) }
            },
            dismissButton = { MeshTextButton(quiet = true, enabled = !state.busy, onClick = { confirmingClose = false }) { Text("Cancel") } },
        )
    }
}

@Composable
// `launch` is a menu row id, or "" for the mesh default; the Overview's spawn
// button pre-selects it before opening this screen.
fun TaskScreen(state: RemoteState, vm: BuildmeshViewModel, selectedMesh: Long, selectMesh: (Long) -> Unit,
    launch: String, selectLaunch: (String) -> Unit, openNode: (Long) -> Unit, openPrompts: () -> Unit = {}) {
    var prompt by rememberSaveable(state.draftNamespace) { mutableStateOf(vm.draft("capture")) }
    // Keep the launch's desktop identity across recreation and re-pairing.
    var speechNamespace by rememberSaveable { mutableStateOf<String?>(null) }
    var speechError by rememberSaveable(state.draftNamespace) { mutableStateOf<String?>(null) }
    val speechInput = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val owner = speechNamespace
        speechNamespace = null
        val current = vm.state.value
        if (owner == null || !current.paired || current.draftNamespace != owner) return@rememberLauncherForActivityResult
        if (result.resultCode == Activity.RESULT_OK) {
            val transcript = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
            if (transcript.isNullOrEmpty()) {
                speechError = "No speech was recognised. Tap the microphone to try again, or type your task."
            } else {
                val separator = if (prompt.isEmpty() || prompt.last().isWhitespace()) "" else " "
                prompt += separator + transcript
                vm.saveDraft("capture", prompt)
                speechError = null
            }
        }
    }
    var savingPrompt by rememberSaveable(state.draftNamespace, stateSaver = PromptEdit.Saver) { mutableStateOf(null) }
    StartedAgentEffect(vm) { id -> prompt = vm.draft("capture"); openNode(id) }
    val options = launchOptions(state.providers, needsPrompt = false, includeUnavailable = true)
    val chosen = options.firstOrNull { it.text("id") == launch }
    val mesh = state.meshes.firstOrNull { it.number("id") == selectedMesh }
    val defaultName = meshDefaultName(mesh, state.providers)
    LaunchedEffect(state.meshes) { if (mesh == null && state.meshes.isNotEmpty()) selectMesh(state.meshes.first().number("id")) }
    // An explicit choice is kept even when it cannot take the prompt, so the
    // user sees why instead of the selection silently changing under them.
    val promptRejected = prompt.isNotBlank() && chosen != null && !supportsPrompt(chosen)
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).imePadding().padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Start something", style = MaterialTheme.typography.headlineSmall)
        Text("Give an agent a task, or leave the prompt empty to open a new session.", color = MeshColors.secondary)
        Selector("Mesh", state.meshes.map { it.number("id") to it.text("name") }, selectedMesh, selectMesh, enabled = !state.busy)
        OutlinedTextField(
            colors = buildmeshTextFieldColors(), enabled = !state.busy,
            value = prompt, onValueChange = { prompt = it; vm.saveDraft("capture", it) },
            label = { Text("What should the agent do?") },
            modifier = Modifier.fillMaxWidth(), minLines = 5, maxLines = 12,
            trailingIcon = {
                IconButton(enabled = !state.busy && speechNamespace == null, onClick = {
                    speechError = null
                    speechNamespace = state.draftNamespace
                    val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                        putExtra(RecognizerIntent.EXTRA_PROMPT, "What should the agent do?")
                        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                    }
                    try {
                        speechInput.launch(intent)
                    } catch (_: ActivityNotFoundException) {
                        speechNamespace = null
                        speechError = "Speech input isn't available on this phone. You can type your task or use your keyboard's microphone."
                    } catch (_: SecurityException) {
                        speechNamespace = null
                        speechError = "Speech input couldn't open. Check your phone's speech input permissions, or type your task."
                    }
                }) { Icon(Icons.Default.Mic, contentDescription = "Dictate task") }
            },
        )
        speechError?.let { Text(it, color = MeshColors.amberStrong) }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val ready = !state.busy && speechNamespace == null
            OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, enabled = ready,
                onClick = openPrompts) { Text("Saved prompts") }
            OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, enabled = ready && prompt.isNotBlank(),
                onClick = { savingPrompt = PromptEdit.new(prompt) }) { Text("Save as prompt") }
        }
        savingPrompt?.let { edit ->
            PromptEditorDialog(edit, vm, state.busy, onClose = { savingPrompt = null }, onSaved = { savingPrompt = null })
        }
        LaunchPicker("Launch configuration", options, launch, selectLaunch, enabled = !state.busy,
            defaultLabel = defaultName?.let { "Mesh default ($it)" } ?: "Mesh default")
        val unavailable = if (launch.isNotEmpty() && chosen == null) "Previous launch unavailable. Choose another launch or Mesh default." else chosen?.text("unavailable_reason").orEmpty()
        if (unavailable.isNotEmpty()) Text(unavailable, color = MeshColors.amberStrong)
        if (options.isEmpty()) Text("No launch configuration is available. Configure an agent harness on the desktop.", color = MeshColors.amberStrong)
        if (promptRejected) Text("${chosen?.text("label")} can't take an initial prompt. Clear the prompt to open a plain session, or choose another launch configuration.", color = MeshColors.amberStrong)
        val fits = fitsLaunch(prompt)
        if (!fits) Text("The prompt must be at most $LAUNCH_PROMPT_MAX_BYTES bytes.", color = MeshColors.amberStrong)
        Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = !state.busy && speechNamespace == null && mesh != null && unavailable.isEmpty() && !promptRejected && fits, onClick = {
            vm.action { api -> startAgent(api, vm, selectedMesh, chosen, prompt) }
        }, modifier = Modifier.fillMaxWidth()) { Text("Start agent") }
        Text("Your draft stays on this phone until the desktop acknowledges the new agent.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
    }
}

@Composable
fun StartedAgentEffect(vm: BuildmeshViewModel, openNode: (Long) -> Unit) {
    LaunchedEffect(vm.startedNode) { if (vm.startedNode != 0L) openNode(vm.takeStartedNode()) }
}

suspend fun startAgent(api: BuildmeshApi, vm: BuildmeshViewModel, meshId: Long, option: JsonObject?, prompt: String) {
    val submission = createNodeBody(meshId, option, prompt, "")
    val outcome = try {
        readCreateNodeOutcome(api.post("/api/nodes/create", createNodeBody(meshId, option, prompt, vm.operationKey(submission))).obj())
    } catch (e: ApiException) {
        if (e.status == 409) vm.settleOperation(submission)
        throw e
    }
    vm.settleOperation(submission)
    if (vm.draft("capture").trim() == prompt.trim()) vm.saveDraft("capture", "")
    vm.acceptNode(outcome.node)
    vm.agentStarted(outcome.node.number("id"))
    vm.notice(when (outcome) {
        is CreateNodeOutcome.Active -> "Agent started"
        is CreateNodeOutcome.StartPending -> "Node created but not started: ${outcome.reason}"
        is CreateNodeOutcome.StartFailed -> "Node created but not started: ${outcome.startError}"
    })
}

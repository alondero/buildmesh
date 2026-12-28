package dev.buildmesh.remote

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.view.KeyEvent
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.KeyboardHide
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.webkit.WebViewAssetLoader
import java.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal const val TERMINAL_OPEN_TIMEOUT_MS = 8_000L

internal suspend fun awaitTerminalOpeningStall(ready: () -> Boolean, status: () -> String): Boolean {
    delay(TERMINAL_OPEN_TIMEOUT_MS)
    return !ready() && status().isEmpty()
}

/**
 * One node's terminal.
 *
 * The pane draws the desktop's semantic-turn banner directly above the
 * terminal surface, where the request is read, so a harness blocked on a
 * person is answered from the screen that shows its prompt (issue #2609).
 * The band is read from the node row's own lifecycle and answers through the
 * desktop's `y\r` / `n\r` keystrokes.
 *
 * Typing goes straight into the agent's own input box (issue #2747): a tap on
 * the terminal opens the keyboard on [TerminalSurface], which sends each key
 * as it is typed. The xterm display itself stays display-only.
 */
@SuppressLint("SetJavaScriptEnabled")
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TerminalPane(api: BuildmeshApi, nodeId: Long, vm: BuildmeshViewModel, tools: TerminalTools = remember { TerminalTools() }) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope { Dispatchers.Main.immediate }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val state by vm.state.collectAsStateWithLifecycle()
    fun node() = state.nodes.firstOrNull { it.number("id") == nodeId }
    var status by remember(nodeId) { mutableStateOf("") }
    // The Compose sheet's draft survives closing the sheet and recreation, so
    // dismissing it by accident never loses a long prompt.
    var draft by rememberSaveable(nodeId) { mutableStateOf("") }
    var composing by rememberSaveable(nodeId) { mutableStateOf(false) }
    // Read from the phone's xterm, which tracks the modes the agent switched
    // on in its output (the desktop snapshot replays them on connect).
    var modes by remember(nodeId) { mutableStateOf(TerminalInputModes()) }
    var cols by remember { mutableIntStateOf(80) }
    var rows by remember { mutableIntStateOf(24) }
    var ready by remember(nodeId) { mutableStateOf(false) }
    var viewport by remember { mutableStateOf(IntSize.Zero) }
    // False once the user has panned the xterm scrollback away from the live
    // tail. xterm's own scroller only answers the mouse wheel, so the phone
    // pans through `attachTouchPan` in the WebView bundle; this carries that
    // position back to the pane so the "latest" control can appear. Keyed by
    // node, because the pane slot is reused when the user switches nodes and
    // a stale tail position would show the control on a fresh terminal.
    var liveTail by remember(nodeId) { mutableStateOf(true) }
    val view = remember(nodeId) { WebView(context) }
    val lightTheme = LocalLightTheme.current
    val currentLightTheme = rememberUpdatedState(lightTheme)
    val textSize = LocalDisplaySettings.current.terminalTextSize
    // Bumped when a modifier is armed or consumed, including by a key the
    // keyboard commits, so the row redraws the chord it will send next.
    val modifierGeneration = remember(nodeId) { mutableIntStateOf(0) }
    val modifiers = remember(nodeId) { QuickModifierLatch { modifierGeneration.intValue++ } }
    val socket = remember(api, nodeId, view) {
        RemoteSocket(api, scope, "terminal", nodeId,
            onStatus = { status = it },
            onOpen = {
                view.evaluateJavascript("window.buildmeshTheme(${currentLightTheme.value}); window.buildmeshLayout(); window.buildmeshReset()", null)
            },
            onData = { bytes ->
                view.evaluateJavascript("window.buildmeshOutput('${Base64.getEncoder().encodeToString(bytes)}')", null)
            }, onUnauthorized = vm::unauthorized)
    }
    fun resize() { socket.send(buildJsonObject { put("type", "resize"); put("cols", cols); put("rows", rows) }.toString()) }
    // Input reports disconnection instead of silently queueing keystrokes.
    fun sendInput(bytes: String): Boolean = !terminalHasNoProcess(node()) && socket.send(bytes).also {
        if (!it) vm.notice("Input was not sent. Reconnect the terminal.")
    }
    // The surface adopts the WebView as its child, so it lives exactly as long
    // as that WebView; a second surface for the same view would find it
    // already parented. Sends go through the latest socket.
    val send by rememberUpdatedState<(String) -> Boolean>({ sendInput(it) })
    val surface = remember(view) { TerminalSurface(context, view, modes = { modes }, modifiers = modifiers, send = { send(it) }) }

    // The node's own row is the source of the request: the desktop's
    // semantic-turn banner reads the same lifecycle, so the phone shows the
    // request the desktop shows, in the desktop's own words.
    val request = node()?.let { nodeInputRequest(it) }
    // The same reply state the waiting deck uses, so the two surfaces cannot
    // drift apart on the labels, the keystrokes or the moment a control
    // retires.
    val reply = rememberInputReply(request, nodeId, state.busy) { id, sequence, onDone ->
        vm.action(onFailed = { onDone(false) }) { client ->
            client.sendKeys(id, sequence)
            onDone(true)
        }
    }

    DisposableEffect(view, socket, lifecycle) {
        val loader = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context)).build()
        view.setBackgroundColor(MeshColors.background.toArgb())
        view.settings.javaScriptEnabled = true
        view.settings.allowFileAccess = false
        view.settings.allowContentAccess = false
        view.settings.domStorageEnabled = false
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                loader.shouldInterceptRequest(request.url) ?: WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), "".byteInputStream())
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
        }
        view.addJavascriptInterface(object {
            @JavascriptInterface fun resize(c: Int, r: Int) { scope.launch {
                cols = c.coerceIn(2, 500); rows = r.coerceIn(2, 500); resize()
            } }
            @JavascriptInterface fun ready() { scope.launch {
                ready = true
                if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) socket.start()
            } }
            @JavascriptInterface fun scrollState(atBottom: Boolean) { scope.launch {
                liveTail = atBottom
            } }
            // A plain tap on the terminal (not a link, not a drag) types into
            // the agent's own input box.
            @JavascriptInterface fun focusInput() { scope.launch {
                if (terminalTakesInput(status == "Connected", node())) surface.showKeyboard()
            } }
            @JavascriptInterface fun modes(applicationCursorKeys: Boolean, bracketedPaste: Boolean) { scope.launch {
                modes = TerminalInputModes(applicationCursorKeys, bracketedPaste)
            } }
            @JavascriptInterface fun openUrl(url: String) { scope.launch {
                val uri = url.toUri().normalizeScheme()
                if (uri.scheme !in listOf("http", "https") || uri.host.isNullOrEmpty()) return@launch
                try {
                    context.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
                } catch (_: ActivityNotFoundException) {
                    vm.notice("No browser is available to open this link.")
                }
            } }
        }, "BuildmeshTerminal")
        view.loadUrl("https://appassets.androidplatform.net/assets/index.html")
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME && ready) socket.start()
            if (event == Lifecycle.Event.ON_PAUSE) socket.stop()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            socket.stop()
            view.removeJavascriptInterface("BuildmeshTerminal")
            view.destroy()
        }
    }
    val noProcess = terminalHasNoProcess(node())
    val processRunning = node()?.flag("process_running") == true
    LaunchedEffect(surface, status, cols, rows, noProcess, processRunning) {
        ViewCompat.setStateDescription(surface, status)
        if (status == "Connected") resize()
    }
    LaunchedEffect(ready, viewport) {
        if (ready && viewport.width > 0 && viewport.height > 0) view.evaluateJavascript("window.buildmeshLayout()", null)
    }
    LaunchedEffect(ready, lightTheme) {
        if (ready) view.evaluateJavascript("window.buildmeshTheme($lightTheme)", null)
    }
    LaunchedEffect(ready, textSize) {
        if (ready) view.evaluateJavascript("window.buildmeshFontSize($textSize)", null)
    }

    val connected = status == "Connected"
    val takesInput = terminalTakesInput(connected, node())
    var failed by remember(nodeId) { mutableStateOf(false) }
    LaunchedEffect(status) {
        if (connected) failed = false else if (status.startsWith("Disconnected")) failed = true
    }
    var openingTimedOut by remember(nodeId) { mutableStateOf(false) }
    val openingAttempt = remember(nodeId) { mutableIntStateOf(0) }
    LaunchedEffect(nodeId, ready, openingAttempt.intValue) {
        openingTimedOut = false
        if (!ready && awaitTerminalOpeningStall({ ready }, { status })) openingTimedOut = true
    }

    fun reconnect() {
        socket.stop()
        if (ready) socket.start() else {
            openingTimedOut = false
            openingAttempt.intValue++
            view.reload()
        }
    }
    DisposableEffect(tools, view, socket, ready) {
        tools.reconnect = ::reconnect
        tools.readText = if (!ready) null else ({ onText ->
            view.evaluateJavascript("window.buildmeshText($TERMINAL_COPY_LINES)") { result ->
                onText(runCatching { Json.decodeFromString<String>(result) }.getOrDefault(""))
            }
        })
        onDispose { tools.reconnect = null; tools.readText = null }
    }

    val processNotice: @Composable (String) -> Unit = { error ->
        node()?.takeIf(::terminalHasNoProcess)?.let { NoProcessNotice(it, state, error) { vm.restartNode(nodeId) } }
    }

    var paneHeight by remember { mutableIntStateOf(0) }
    val bandMaxHeight = if (paneHeight == 0) 240.dp else with(LocalDensity.current) { (paneHeight / 2).toDp() }
    Column(Modifier.fillMaxSize().imePadding().onSizeChanged { paneHeight = it.height }) {
        SemanticTurnBand(request, reply, maxHeight = bandMaxHeight)
        processNotice("")
        if (connected) {
            AndroidView(factory = { surface }, modifier = Modifier.fillMaxWidth().weight(1f)
                .semantics { stateDescription = status }
                .onSizeChanged { viewport = it })
        } else {
            Column(Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 32.dp, vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically)) {
                if (status.isNotEmpty()) {
                    val faulted = status.startsWith("Disconnected") || status == "Reconnecting…"
                    Text(status, style = MaterialTheme.typography.titleSmall, textAlign = TextAlign.Center,
                        color = if (faulted) MeshColors.amberStrong else MeshColors.secondary,
                        modifier = Modifier.semantics { stateDescription = status })
                }
                Text(
                    when {
                        status.startsWith("Disconnected") -> "The terminal is not connected. Reconnect to try again."
                        openingTimedOut -> "The terminal did not open. Reconnect to try again."
                        failed -> "Reconnecting to the terminal…"
                        else -> "Opening the terminal…"
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MeshColors.secondary,
                    textAlign = TextAlign.Center,
                )
                if (failed || openingTimedOut) OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small,
                    onClick = ::reconnect) { Text("Reconnect") }
            }
        }
        // flags are plain fields, so reading them alone would leave Shift
        // drawn as on after the keyboard consumed it.
        val shiftOn = modifierGeneration.intValue.let { modifiers.shiftOn }
        val ctrlOn = modifiers.ctrlOn
        TerminalKeyRows(
            takesInput = takesInput, shiftOn = shiftOn, ctrlOn = ctrlOn,
            onLatest = if (liveTail) null else ({ view.evaluateJavascript("window.buildmeshScrollToBottom()", null) }),
            showKeyboard = surface::showKeyboard, hideKeyboard = surface::hideKeyboard,
            compose = { modifiers.consume(); surface.hideKeyboard(); composing = true },
            toggle = { it.toggle(modifiers) },
            press = { sendInput(modifiers.sequence(it, modes)) },
        )
    }

    if (composing) TerminalComposeSheet(
        draft = draft, onDraft = { draft = it }, enabled = takesInput,
        notice = { processNotice(state.error) },
        onDismiss = { composing = false },
        onInsert = { submit ->
            if (sendInput(composePaste(draft, modes))) {
                draft = ""
                composing = false
                // Enter goes separately, after the paste has settled in the
                // agent's box (see COMPOSE_SUBMIT_GAP_MS).
                if (submit) scope.launch { delay(COMPOSE_SUBMIT_GAP_MS); sendInput("\r") }
            }
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TerminalKeyRows(
    takesInput: Boolean, shiftOn: Boolean, ctrlOn: Boolean, onLatest: (() -> Unit)?,
    showKeyboard: () -> Unit, hideKeyboard: () -> Unit, compose: () -> Unit,
    toggle: (QuickModifier) -> Unit, press: (TerminalQuickKey) -> Unit,
) {
    val keyboardOpen = WindowInsets.isImeVisible
    val enter = terminalQuickKeys.first { it.keyCode == KeyEvent.KEYCODE_ENTER }
    val (firstKeys, modifiedKeys) = (terminalQuickKeys - enter).partition { it.keyCode == KeyEvent.KEYCODE_ESCAPE || it.interrupt }
    val typing: @Composable () -> Unit = {
        IconButton(enabled = takesInput, onClick = { if (keyboardOpen) hideKeyboard() else showKeyboard() }) {
            if (keyboardOpen) Icon(Icons.Outlined.KeyboardHide, contentDescription = "Hide keyboard")
            else Icon(Icons.Outlined.Keyboard, contentDescription = "Type into the agent")
        }
        MeshTextButton(enabled = takesInput, onClick = compose, contentPadding = KeyPadding) { Text("Compose", maxLines = 1) }
    }
    val key: @Composable (TerminalQuickKey, Dp) -> Unit = { key, width ->
        MeshTextButton(enabled = takesInput, onClick = { press(key) }, contentPadding = KeyPadding,
            modifier = Modifier.widthIn(min = width).heightIn(min = 48.dp)) { Text(key.caption(shiftOn, ctrlOn), maxLines = 1) }
    }
    val modifierKeys: @Composable (Dp) -> Unit = { width ->
        quickModifiers.forEach { held ->
            val on = if (held.label == "Shift") shiftOn else ctrlOn
            QuickModifierButton(held.label, on, takesInput, Modifier.widthIn(min = width).heightIn(min = 48.dp)) { toggle(held) }
        }
    }
    val short = LocalWindowLayout.current.short
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
        val stacked = !short && !keyboardOpen && maxWidth < OneRowMinWidth
        val share = if (stacked) maxWidth / (quickModifiers.size + modifiedKeys.size) else MinKey
        Column(Modifier.fillMaxWidth()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                KeyRow(Modifier.weight(1f, fill = stacked)) {
                    typing()
                    firstKeys.forEach { key(it, MinKey) }
                    if (!stacked) {
                        modifierKeys(MinKey)
                        modifiedKeys.forEach { key(it, MinKey) }
                    }
                }
                key(enter, MinKey)
                if (onLatest != null) MeshTextButton(onClick = onLatest, contentPadding = KeyPadding) { Text("Latest", maxLines = 1) }
            }
            if (stacked) KeyRow(Modifier.fillMaxWidth()) {
                modifierKeys(share)
                modifiedKeys.forEach { key(it, share) }
            }
        }
    }
}

private val KeyPadding = PaddingValues(horizontal = 8.dp)
private val MinKey = 48.dp
private val OneRowMinWidth = 640.dp

@Composable
private fun KeyRow(modifier: Modifier, content: @Composable RowScope.() -> Unit) =
    Row(modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically, content = content)

/** Shift or Ctrl. Filled while it will apply to the next key. */
@Composable
private fun QuickModifierButton(label: String, on: Boolean, enabled: Boolean, modifier: Modifier, onClick: () -> Unit) {
    TextButton(
        enabled = enabled,
        onClick = onClick,
        contentPadding = KeyPadding,
        colors = if (on) ButtonDefaults.textButtonColors(
            containerColor = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        ) else ButtonDefaults.textButtonColors(contentColor = MeshColors.accentStrong),
        modifier = modifier.semantics { stateDescription = if (on) "on, applies to the next key" else "off" },
    ) { Text(label, maxLines = 1) }
}

/**
 * Long prompts, swipe typing and dictation.
 *
 * Typing in the terminal asks the keyboard for one character at a time, which
 * turns off autocorrect, swipe and the keyboard's microphone. This sheet gives
 * them back for writing prose, then puts the text into the agent's own input
 * box: **Send** also presses Enter, **Insert** leaves it in the box to edit or
 * complete there.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TerminalComposeSheet(
    draft: String, onDraft: (String) -> Unit, enabled: Boolean, notice: @Composable () -> Unit,
    onDismiss: () -> Unit, onInsert: (submit: Boolean) -> Unit,
) {
    val focus = remember { FocusRequester() }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 16.dp).imePadding().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Compose", style = MaterialTheme.typography.titleLarge)
            Text("Goes into the agent's own input box. Your keyboard's autocorrect, swipe and microphone work here.",
                style = MaterialTheme.typography.bodySmall)
            OutlinedTextField(colors = buildmeshTextFieldColors(), value = draft, onValueChange = onDraft,
                label = { Text("Message to the agent") }, minLines = 3, maxLines = 8,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, autoCorrectEnabled = true),
                modifier = Modifier.fillMaxWidth().focusRequester(focus))
            notice()
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                MeshTextButton(enabled = enabled && draft.isNotBlank(), onClick = { onInsert(false) }) { Text("Insert") }
                Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = enabled && draft.isNotBlank(), onClick = { onInsert(true) }) { Text("Send") }
            }
        }
        // The sheet's content lives in its own window and attaches after the
        // first frame; requesting focus before that throws, so wait for it.
        LaunchedEffect(Unit) {
            withFrameNanos { }
            focus.requestFocus()
        }
    }
}

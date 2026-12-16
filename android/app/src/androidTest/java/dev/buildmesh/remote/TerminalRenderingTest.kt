package dev.buildmesh.remote

import android.app.Application
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.content.IntentFilter
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.inputmethod.EditorInfo
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.core.view.ViewCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.jsonArray
import okhttp3.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString.Companion.encodeUtf8
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class TerminalRenderingTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private fun webView(view: View): WebView? = when (view) {
        is WebView -> view
        is ViewGroup -> (0 until view.childCount).firstNotNullOfOrNull { webView(view.getChildAt(it)) }
        else -> null
    }

    private fun evaluate(view: WebView, script: String): String {
        val result = ArrayBlockingQueue<String>(1)
        compose.runOnUiThread { view.evaluateJavascript(script) { result.offer(it) } }
        return result.poll(5, TimeUnit.SECONDS) ?: error("WebView did not evaluate terminal state")
    }

    @Test fun terminalLinkTapsDispatchBrowserIntentsWithoutNavigatingTheWebView() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        SessionStore(app).clear()
        MockWebServer().use { server ->
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setBody("{\"ticket\":\"link-test\"}"))
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("https://example.com/plain\r\n\u001b]8;;https://example.com/hyper\u0007Open browser\u001b]8;;\u0007\r\n")
                }
            }))
            val api = BuildmeshApi(server.url("/").toString())
            val vm = BuildmeshViewModel(app)
            try {
                compose.setContent { BuildmeshTheme { TerminalPane(api, 7, vm) } }
                compose.waitUntil(10000) {
                    compose.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Connected"))
                        .fetchSemanticsNodes().isNotEmpty()
                }
                lateinit var view: WebView
                compose.runOnUiThread { view = webView(compose.activity.window.decorView) ?: error("Native terminal missing") }
                // Block the browser activity while checking the real WebView
                // touch -> JS bridge -> ACTION_VIEW handoff on this device.
                val instrumentation = InstrumentationRegistry.getInstrumentation()
                val browserFilter = IntentFilter(Intent.ACTION_VIEW).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                    addDataScheme("https")
                    addDataScheme("javascript")
                }
                val browser = instrumentation.addMonitor(browserFilter,
                    Instrumentation.ActivityResult(Activity.RESULT_OK, null), true)
                try {
                    compose.waitUntil(10000) {
                        evaluate(view, "document.querySelector('.xterm-rows').innerText")
                            .replace('\u00a0', ' ').contains("Open browser")
                    }
                    listOf("https://example.com/plain", "Open browser").forEachIndexed { index, label ->
                        val coordinates = Json.parseToJsonElement(Json.parseToJsonElement(evaluate(view, """
                            JSON.stringify((() => {
                              const row = [...document.querySelectorAll('.xterm-rows > div')].find(el => el.textContent.replace(/\s/g, ' ').includes('$label'));
                              const box = row.getBoundingClientRect();
                              return [box.x + 5, box.y + box.height / 2];
                            })())
                        """)).jsonPrimitive.content).jsonArray.map { it.jsonPrimitive.content.toFloat() }
                        compose.runOnUiThread {
                            val now = SystemClock.uptimeMillis()
                            listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP).forEachIndexed { offset, action ->
                                val event = MotionEvent.obtain(now, now + offset * 50, action,
                                    coordinates[0] * view.resources.displayMetrics.density,
                                    coordinates[1] * view.resources.displayMetrics.density, 0)
                                view.dispatchTouchEvent(event)
                                event.recycle()
                            }
                        }
                        compose.waitUntil(5000) { browser.hits == index + 1 }
                    }
                    assertEquals("https://appassets.androidplatform.net/assets/index.html",
                        Json.parseToJsonElement(evaluate(view, "location.href")).jsonPrimitive.content)
                    evaluate(view, "window.BuildmeshTerminal.openUrl('HTTPS://example.com/upper')")
                    compose.waitUntil(5000) { browser.hits == 3 }
                    evaluate(view, "window.BuildmeshTerminal.openUrl('javascript:alert(1)')")
                    compose.waitForIdle()
                    assertEquals("Non-HTTP links cannot launch an activity", 3, browser.hits)
                    var typing = true
                    compose.runOnUiThread { typing = (view.parent as View).isFocused }
                    assertFalse("A link tap opens the link, not the keyboard", typing)
                } finally {
                    instrumentation.removeMonitor(browser)
                }

            } finally {
                compose.runOnUiThread { vm.forget() }
                api.close()
            }
        }
    }

    @Test fun switchingNodesDropsThePreviousConnectionStatus() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        SessionStore(app).clear()
        MockWebServer().use { server ->
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setBody("{\"ticket\":\"node-switch\"}"))
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {}))
            val api = BuildmeshApi(server.url("/").toString())
            val vm = BuildmeshViewModel(app)
            val nodeId = mutableStateOf(7L)
            try {
                compose.setContent { BuildmeshTheme { TerminalPane(api, nodeId.value, vm) } }
                compose.waitUntil(10000) {
                    compose.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Connected"))
                        .fetchSemanticsNodes().isNotEmpty()
                }

                compose.runOnIdle { nodeId.value = 8L }
                compose.waitForIdle()

                assertTrue(
                    "The next node must not inherit the previous node's Connected state",
                    compose.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Connected"))
                        .fetchSemanticsNodes().isEmpty(),
                )
            } finally {
                compose.runOnUiThread { vm.forget() }
                api.close()
            }
        }
    }

    @Test fun realTerminalRendersSnapshotAndBinaryOutputWithUsableGeometryAndInput() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        SessionStore(app).clear()
        MockWebServer().use { server ->
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            val frames = ConcurrentLinkedQueue<String>()
            val live = AtomicReference<WebSocket?>()
            server.enqueue(MockResponse().setBody("{\"ticket\":\"test-socket\"}"))
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    live.set(webSocket)
                    // The snapshot replays a device-attributes query (which must
                    // not be answered from the phone) and the agent's modes:
                    // application cursor keys and bracketed paste.
                    webSocket.send("Native snapshot\r\n\u001b[c\u001b[?1h\u001b[?2004h" + "context line\r\n".repeat(6))
                    webSocket.send("Live Unicode ✓\r\n".encodeUtf8())
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    frames.add(text)
                }
            }))
            val api = BuildmeshApi(server.url("/").toString())
            val vm = BuildmeshViewModel(app)
            try {
                compose.setContent { BuildmeshTheme { TerminalPane(api, 7, vm) } }
                compose.waitUntil(10000) {
                    compose.onAllNodes(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Connected"))
                        .fetchSemanticsNodes().isNotEmpty()
                }
                lateinit var view: WebView
                compose.runOnUiThread { view = webView(compose.activity.window.decorView) ?: error("Native terminal missing") }
                try {
                    compose.waitUntil(10000) {
                        evaluate(view, "document.querySelector('.xterm-rows').innerText").contains("Live Unicode")
                    }
                } catch (e: Exception) {
                    throw AssertionError("Terminal did not render live output: " + evaluate(view,
                        "JSON.stringify({rows:document.querySelector('.xterm-rows')?.innerText,screen:document.querySelector('.xterm-screen')?.getBoundingClientRect().toJSON()})"), e)
                }
                val rendered = Json.parseToJsonElement(evaluate(view, "document.querySelector('.xterm-rows').innerText")).jsonPrimitive.content
                assertTrue(rendered.contains("Native snapshot"))
                assertTrue(rendered.contains("Live Unicode ✓"))
                assertTrue(evaluate(view, "document.querySelector('.xterm-screen').getBoundingClientRect().height").toDouble() > 100)
                val position = IntArray(2)
                compose.runOnUiThread { view.getLocationOnScreen(position) }
                compose.waitUntil(10000) {
                    val screen = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()
                        ?: error("Could not capture the native terminal")
                    try {
                        val width = view.width.coerceAtMost(screen.width - position[0])
                        val height = view.height.coerceAtMost(screen.height - position[1])
                        val pixels = IntArray(width * height)
                        screen.getPixels(pixels, 0, width, position[0], position[1], width, height)
                        pixels.count {
                            android.graphics.Color.red(it) > 150 && android.graphics.Color.green(it) > 150 && android.graphics.Color.blue(it) > 150
                        } > 200
                    } finally { screen.recycle() }
                }
                assertTrue(frames.filter { it.startsWith('{') }.map { Json.parseToJsonElement(it).obj() }
                    .any { it.text("type") == "resize" && it.number("cols") > 10 && it.number("rows") > 5 })
                val input = { frames.filter { !it.startsWith('{') } }
                assertTrue("There is no second prompt box under the terminal",
                    compose.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isEmpty())

                // A plain tap on the terminal makes it the keyboard's target, and
                // each edit the keyboard makes reaches the agent as it is made.
                val surface = view.parent as TerminalSurface
                compose.runOnUiThread {
                    assertEquals("Connected", ViewCompat.getStateDescription(surface)?.toString())
                    val now = SystemClock.uptimeMillis()
                    listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP).forEachIndexed { offset, action ->
                        val event = MotionEvent.obtain(now, now + offset * 50, action, view.width / 2f, view.height / 2f, 0)
                        view.dispatchTouchEvent(event)
                        event.recycle()
                    }
                }
                compose.waitUntil(5000) {
                    var focused = false
                    compose.runOnUiThread { focused = surface.isFocused }
                    focused
                }
                compose.runOnUiThread {
                    // The same connection a soft keyboard is handed. Its
                    // EditorInfo asks for suggestion-free, character input.
                    val editor = EditorInfo()
                    val keyboard = surface.onCreateInputConnection(editor)
                    assertTrue(editor.inputType and InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS != 0)
                    keyboard.commitText("/", 1)
                    keyboard.commitText("s", 1)
                    keyboard.setComposingText("k", 1)
                    keyboard.finishComposingText()
                    surface.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL))
                    surface.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL))
                }
                compose.waitUntil(5000) { input().size >= 4 }
                assertEquals(listOf("/", "s", "k", "\u007f"), input())

                // Compose puts prose into the agent's own box: Insert leaves it
                // there; Send presses Enter separately once the paste settled.
                compose.onNodeWithText("Compose").performClick()
                compose.onNode(hasSetTextAction()).performTextInput("pwd")
                compose.onNodeWithText("Insert").performClick()
                compose.waitUntil(5000) { compose.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isEmpty() }
                compose.onNodeWithText("Compose").performClick()
                compose.onNode(hasSetTextAction()).performTextInput("two\nlines")
                compose.onNodeWithText("Send").performClick()
                compose.waitUntil(5000) { input().size >= 7 }

                // Shift applies to the next key, so Shift then Tab is the mode
                // chord. There is no dedicated Shift+Tab button.
                compose.onNodeWithText("Shift").performScrollTo().performClick()
                compose.onNodeWithText("⇧Tab").performScrollTo().performClick()
                listOf("←", "→", "Enter").forEach {
                    compose.onNodeWithText(it).performScrollTo().performClick()
                }
                // Ctrl applies to the next typed character. J is the newline
                // Claude Code, Codex and OpenCode share, because Enter submits.
                compose.onNodeWithText("Ctrl").performScrollTo().performClick()
                compose.runOnUiThread {
                    val editor = EditorInfo()
                    val keyboard = surface.onCreateInputConnection(editor)
                    keyboard.commitText("j", 1)
                }
                compose.waitUntil(5000) { input().size >= 12 }
                assertEquals("Only explicit native input reaches the PTY; arrows follow the agent's cursor-key mode",
                    listOf("/", "s", "k", "\u007f",
                        "\u001b[200~pwd\u001b[201~", "\u001b[200~two\rlines\u001b[201~", "\r",
                        "\u001b[Z", "\u001bOD", "\u001bOC", "\r", "\n"),
                    input())
                assertTrue("Shift+Tab is Shift then Tab, not its own key",
                    compose.onAllNodesWithText("Shift+Tab").fetchSemanticsNodes().isEmpty())
                // The approval keys live in the band above the terminal now,
                // where the request they answer is named. A bare `y` in the
                // quick-key row would approve whichever prompt the agent
                // happens to show next.
                listOf("y", "n").forEach {
                    assertTrue("The $it quick key must not be offered",
                        compose.onAllNodesWithText(it).fetchSemanticsNodes().isEmpty())
                }

                // Touch scrolling (the phone has no wheel, so the xterm scrollback
                // is only reachable through the shared touch-pan bridge). Fill the
                // scrollback with numbered lines first, so the rendered rows say
                // which part of the history is on screen.
                val socket = live.get() ?: error("Terminal socket never opened")
                socket.send((0 until 600).joinToString("") { "history $it\r\n" })
                compose.waitUntil(10000) {
                    evaluate(view, "document.querySelector('.xterm-rows').innerText").contains("history 599")
                }
                // The finger has to travel DOWN to walk back through the history:
                // the shared bridge maps a downward drag to a negative scroll,
                // which is the direction that reaches older output. Dragging up
                // moves toward the newest line, which is a no-op at the tail.
                val dragged = evaluate(view, """
                    (function () {
                      const el = document.querySelector('.xterm');
                      if (!el) return 'no .xterm';
                      const touch = (type, y) => {
                        const t = new Touch({identifier: 1, target: el, clientX: 10, clientY: y});
                        return new TouchEvent(type, {touches: [t], targetTouches: [t], changedTouches: [t], bubbles: true, cancelable: true});
                      };
                      el.dispatchEvent(touch('touchstart', 120));
                      el.dispatchEvent(touch('touchmove', 500));
                      el.dispatchEvent(touch('touchend', 500));
                      return 'dragged';
                    })()
                """)
                assertTrue("Touch drag did not reach the terminal surface: $dragged", dragged.contains("dragged"))
                // The last line has left the screen, so the viewport really is
                // back in the history rather than still pinned to the tail.
                compose.waitUntil(10000) {
                    !evaluate(view, "document.querySelector('.xterm-rows').innerText").contains("history 599")
                }
                compose.waitUntil(10000) {
                    compose.onAllNodesWithText("Latest").fetchSemanticsNodes().isNotEmpty()
                }
                compose.onNodeWithText("Latest").performClick()
                compose.waitUntil(10000) {
                    compose.onAllNodesWithText("Latest").fetchSemanticsNodes().isEmpty()
                }
                compose.waitUntil(10000) {
                    evaluate(view, "document.querySelector('.xterm-rows').innerText").contains("history 599")
                }

                assertEquals("/api/ws-ticket", server.takeRequest(5, TimeUnit.SECONDS)!!.path)
                assertEquals("/ws/terminal/7?ticket=test-socket", server.takeRequest(5, TimeUnit.SECONDS)!!.path)
            } finally {
                compose.runOnUiThread { vm.forget() }
                api.close()
            }
        }
    }
}

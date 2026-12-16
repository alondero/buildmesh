package dev.buildmesh.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MeshRoomTextTest {
    @Test fun filePathFromCodeRecognisesSourcePathsAndStripsLineSuffixes() {
        assertEquals("src/components/Terminal/TerminalManager.ts", filePathFromCode("src/components/Terminal/TerminalManager.ts"))
        assertEquals("crates/core/src/pty/mod.rs", filePathFromCode("crates/core/src/pty/mod.rs:120"))
        assertEquals("./docs/guide.md", filePathFromCode("./docs/guide.md:4:2"))
        assertEquals("C:\\repo\\src\\main.rs", filePathFromCode("C:\\repo\\src\\main.rs"))
        assertEquals("/home/user/repo/notes.md", filePathFromCode("/home/user/repo/notes.md"))
        assertNull(filePathFromCode("build/run.bat"))
        assertNull(filePathFromCode("./setup.exe"))
    }

    @Test fun filePathFromCodeAcceptsKnownExtensionsAndRejectsProse() {
        assertEquals("package.json", filePathFromCode("package.json"))
        assertEquals("DESIGN.md", filePathFromCode("DESIGN.md"))
        assertNull(filePathFromCode("array.map"))
        assertNull(filePathFromCode("useState"))
        assertNull(filePathFromCode("npm run verify"))
        assertNull(filePathFromCode("WEBGL_lose_context"))
        assertNull(filePathFromCode("origin/main"))
        assertNull(filePathFromCode(""))
        assertNull(filePathFromCode("https://example.com/a.ts"))
    }

    @Test fun isAbsolutePathRecognisesRootedShapes() {
        assertTrue(isAbsolutePath("/home/user/a.md"))
        assertTrue(isAbsolutePath("~/a.md"))
        assertTrue(isAbsolutePath("C:/repo/a.md"))
        assertTrue(isAbsolutePath("C:\\repo\\a.md"))
        assertTrue(isAbsolutePath("\\\\server\\share\\a.md"))
        assertFalse(isAbsolutePath("src/a.md"))
        assertFalse(isAbsolutePath("./src/a.md"))
    }

    @Test fun resolveChatPathResolvesRelativeAndKeepsAbsoluteOnlyInsideTheCheckout() {
        assertEquals("/home/user/repo/src/a.ts", resolveChatPath("src/a.ts", "/home/user/repo"))
        assertEquals("/home/user/repo/src/a.ts", resolveChatPath("./src/a.ts", "/home/user/repo/"))
        assertEquals("C:\\repo\\src\\a.ts", resolveChatPath("src\\a.ts", "C:\\repo"))
        assertEquals("/home/user/repo/src/a.ts", resolveChatPath("/home/user/repo/src/a.ts", "/home/user/repo"))
        assertEquals("C:/Repo/src/a.ts", resolveChatPath("C:/Repo/src/a.ts", "C:\\repo"))
        assertNull(resolveChatPath("/etc/hosts", "/home/user/repo"))
        assertNull(resolveChatPath("/home/user/repo-other/a.ts", "/home/user/repo"))
    }

    @Test fun resolveChatPathRefusesHomeTraversalNetworkAndMissingBase() {
        assertNull(resolveChatPath("~/notes.md", "/home/user/repo"))
        assertNull(resolveChatPath("../other/a.ts", "/home/user/repo"))
        assertNull(resolveChatPath("/home/user/repo/../x.ts", "/home/user/repo"))
        assertNull(resolveChatPath("//evil.example/x.md", "/home/user/repo"))
        assertNull(resolveChatPath("\\\\server\\share\\a.md", "C:\\repo"))
        assertNull(resolveChatPath("src/a.ts", null))
        assertNull(resolveChatPath("src/a.ts", ""))
    }

    @Test fun filePathFromLinkDecodesTargetsAndSurvivesMalformedEscapes() {
        assertNull(filePathFromLink("docs/my%20guide.md"))
        assertEquals("docs/guide.md", filePathFromLink("docs/guide.md:12"))
        assertNull(filePathFromLink("docs/%FF.md"))
        assertNull(filePathFromLink("//evil.example/x.md"))
    }

    @Test fun isWebUrlTellsWebAddressesFromFiles() {
        assertTrue(isWebUrl("https://github.com/acme/demo/pull/1"))
        assertTrue(isWebUrl("mailto:dev@example.com"))
        assertFalse(isWebUrl("docs/guide.md"))
    }

    @Test fun findIssueReferencesFindsNumbersInProseButNotWordsOrAnchors() {
        val text = "Fixes #12, see (#345) and issue#9 at example.com/page#77; colour #fff"
        assertEquals(
            listOf("#12" to 12L, "#345" to 345L),
            findIssueReferences(text).map { text.substring(it.start, it.end) to it.number },
        )
        val first = findIssueReferences("#7 first")
        assertEquals(listOf(IssueReference(0, 2, 7)), first)
        assertTrue(findIssueReferences("step #1-of-3").isEmpty())
    }

    @Test fun paragraphsParseStrongEmphasisAndInlineCodeWithResolvedPaths() {
        val blocks = parseChatBlocks("Hello **bold** and *ital* and `src/a.ts`")
        assertEquals(1, blocks.size)
        val paragraph = blocks.single() as ChatBlock.Paragraph
        assertEquals(
            listOf(
                ChatInline.Text("Hello "),
                ChatInline.Strong(listOf(ChatInline.Text("bold"))),
                ChatInline.Text(" and "),
                ChatInline.Emphasis(listOf(ChatInline.Text("ital"))),
                ChatInline.Text(" and "),
                ChatInline.Code("src/a.ts", "src/a.ts", null),
            ),
            paragraph.inlines,
        )
        val resolved = (parseChatBlocks("`src/a.ts`", "/repo").single() as ChatBlock.Paragraph)
            .inlines.single() as ChatInline.Code
        assertEquals("src/a.ts", resolved.filePath)
        assertEquals("/repo/src/a.ts", resolved.resolvedPath)
        val command = (parseChatBlocks("`npm run verify`").single() as ChatBlock.Paragraph)
            .inlines.single() as ChatInline.Code
        assertNull(command.filePath)
        assertNull(command.resolvedPath)
    }

    @Test fun linksParseWebUrlsAndFilePaths() {
        val link = (parseChatBlocks("[guide](docs/guide.md:12)", "/repo").single() as ChatBlock.Paragraph)
            .inlines.single() as ChatInline.Link
        assertEquals("docs/guide.md:12", link.href)
        assertEquals(listOf(ChatInline.Text("guide")), link.children)
        assertEquals("docs/guide.md", link.filePath)
        assertEquals("/repo/docs/guide.md", link.resolvedPath)
        assertFalse(link.web)

        val web = (parseChatBlocks("[site](https://example.com/x)").single() as ChatBlock.Paragraph)
            .inlines.single() as ChatInline.Link
        assertEquals("https://example.com/x", web.href)
        assertTrue(web.web)
        assertNull(web.filePath)
        assertNull(web.resolvedPath)
    }

    @Test fun issueReferencesAndBareUrlsAreInlinesOnlyInPlainText() {
        val refs = (parseChatBlocks("Fixes #12 and (#345) but not issue#9").single() as ChatBlock.Paragraph).inlines
        assertEquals(
            listOf(
                ChatInline.Text("Fixes "),
                ChatInline.IssueRef("#12", 12),
                ChatInline.Text(" and ("),
                ChatInline.IssueRef("#345", 345),
                ChatInline.Text(") but not issue#9"),
            ),
            refs,
        )
        val inCode = (parseChatBlocks("`#12`").single() as ChatBlock.Paragraph).inlines
        assertEquals(listOf(ChatInline.Code("#12", null, null)), inCode)
        val inLink = (parseChatBlocks("[#12](https://example.com)").single() as ChatBlock.Paragraph).inlines
        assertEquals(
            listOf(ChatInline.Link("https://example.com", listOf(ChatInline.Text("#12")), null, null, true)),
            inLink,
        )
        val bareUrl = (parseChatBlocks("See https://example.com/a.").single() as ChatBlock.Paragraph).inlines
        assertEquals(
            listOf(
                ChatInline.Text("See "),
                ChatInline.Link(
                    "https://example.com/a",
                    listOf(ChatInline.Text("https://example.com/a")),
                    null,
                    null,
                    true,
                ),
                ChatInline.Text("."),
            ),
            bareUrl,
        )
    }

    @Test fun blockParserHandlesHeadingsRulesListsQuotesAndFences() {
        val text = "# Title\n\n## Sub\n\nParagraph line\n\n---\n\n" +
            "- one\n- two *em*\n\n3. first\n4. second\n\n> quoted **bold**\n\n" +
            "```kotlin\nval x = 1\nval y = 2\n```"
        val blocks = parseChatBlocks(text)
        assertEquals(10, blocks.size)
        assertEquals(ChatBlock.Heading(1, listOf(ChatInline.Text("Title"))), blocks[0])
        assertEquals(ChatBlock.Heading(2, listOf(ChatInline.Text("Sub"))), blocks[1])
        assertEquals(ChatBlock.Paragraph(listOf(ChatInline.Text("Paragraph line"))), blocks[2])
        assertEquals(ChatBlock.Rule, blocks[3])
        assertEquals(ChatBlock.BulletItem(listOf(ChatInline.Text("one"))), blocks[4])
        assertEquals(
            ChatBlock.BulletItem(listOf(ChatInline.Text("two "), ChatInline.Emphasis(listOf(ChatInline.Text("em"))))),
            blocks[5],
        )
        assertEquals(ChatBlock.OrderedItem(3, listOf(ChatInline.Text("first"))), blocks[6])
        assertEquals(ChatBlock.OrderedItem(4, listOf(ChatInline.Text("second"))), blocks[7])
        assertEquals(
            ChatBlock.BlockQuote(
                listOf(ChatBlock.Paragraph(listOf(ChatInline.Text("quoted "), ChatInline.Strong(listOf(ChatInline.Text("bold")))))),
            ),
            blocks[8],
        )
        assertEquals(ChatBlock.CodeBlock("kotlin", "val x = 1\nval y = 2"), blocks[9])
    }

    @Test fun blockParserHandlesQuotesFencesSetextAndIndentedCode() {
        val quoted = parseChatBlocks("> quoted **bold**").single() as ChatBlock.BlockQuote
        assertEquals(
            listOf(ChatBlock.Paragraph(listOf(ChatInline.Text("quoted "), ChatInline.Strong(listOf(ChatInline.Text("bold")))))),
            quoted.blocks,
        )
        val fenced = parseChatBlocks("```kotlin\nval x = 1\nval y = 2\n```").single()
        assertEquals(ChatBlock.CodeBlock("kotlin", "val x = 1\nval y = 2"), fenced)
        val tilde = parseChatBlocks("~~~\nplain\n~~~").single()
        assertEquals(ChatBlock.CodeBlock(null, "plain"), tilde)
        val setext = parseChatBlocks("Title\n===").single()
        assertEquals(ChatBlock.Heading(1, listOf(ChatInline.Text("Title"))), setext)
        val indented = parseChatBlocks("    indented code").single()
        assertEquals(ChatBlock.CodeBlock(null, "indented code"), indented)
        val escaped = (parseChatBlocks("\\*not em\\*").single() as ChatBlock.Paragraph).inlines
        assertEquals(listOf(ChatInline.Text("*not em*")), escaped)
    }
}

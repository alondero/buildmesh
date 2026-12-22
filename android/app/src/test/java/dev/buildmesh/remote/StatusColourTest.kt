package dev.buildmesh.remote

import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Test

class StatusColourTest {
    @Test fun darkStatusesKeepTheSharedHues() {
        MeshStatusTable.entries.forEach { assertEquals(it.status, Color(it.hex), statusColour(it.status, DarkMeshColors)) }
    }

    @Test fun lightStatusesUseTheLightPalette() {
        assertEquals(LightMeshColors.accent, statusColour("running", LightMeshColors))
        assertEquals(LightMeshColors.accentStrong, statusTextColour("running", LightMeshColors))
        assertEquals(LightMeshColors.amberStrong, statusTextColour("awaiting_input", LightMeshColors))
        MeshStatusTable.entries.forEach { statusColour(it.status, LightMeshColors); statusTextColour(it.status, LightMeshColors) }
    }

    @Test fun aStatusThisBuildDoesNotKnowReadsAsAnError() {
        assertEquals(LightMeshColors.red, statusColour("from-a-newer-desktop", LightMeshColors))
    }
}

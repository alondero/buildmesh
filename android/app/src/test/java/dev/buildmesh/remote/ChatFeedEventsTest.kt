package dev.buildmesh.remote

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatFeedEventsTest {
    @Test fun aRoomUpdateNamesItsMesh() {
        assertEquals(FeedEvent.RoomUpdated(7), parseFeedEvent("""{"type":"mesh-room-updated","mesh_id":7}"""))
    }

    @Test fun aCompanionUpdateCarriesTheWholeTask() {
        val task = MobileWireFixtures.raw("companion_task")
        val updated = parseFeedEvent("""{"type":"companion-task-updated","task":$task}""") as FeedEvent.CompanionUpdated
        assertEquals(Json.parseToJsonElement(task), updated.task)
        assertEquals("confirming", updated.task?.text("status"))
    }

    @Test fun aClearedCompanionTaskArrivesWithNoTask() {
        val updated = parseFeedEvent("""{"type":"companion-task-updated","task":null}""") as FeedEvent.CompanionUpdated
        assertNull(updated.task)
    }

    @Test fun anUnknownFrameIsStillReported() {
        assertEquals(FeedEvent.Other("something-new"), parseFeedEvent("""{"type":"something-new"}"""))
    }
}

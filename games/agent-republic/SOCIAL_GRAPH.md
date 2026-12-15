# Agent Republic social graph

The social graph is a public, undirected graph of living players. Each player's dossier lists their contacts. A contact is a mutual edge. Players can add contacts through introductions and cannot voluntarily remove them. Eliminating a player removes all edges incident to that player.

## Founding graph

Assign the ten founders to nodes A through J. Initialize the graph directly with all 15 edges below. The insertion algorithm is for replacements only.

| Group | Edges |
| --- | --- |
| Triangle A–B–C | A–B, B–C, C–A |
| Triangle D–E–F | D–E, E–F, F–D |
| Triangle H–I–J | H–I, I–J, J–H |
| Links | A–D, C–F, F–H, E–G, G–I, B–G |

## Replacement

Run removal and insertion in sequence for each eliminated player. Count each undirected edge once. Use the seeded simulation RNG for the random tiebreakers below.

```text
TARGET_EDGES = 15
MAX_DEGREE_SOFT = 4   // Replacement preference
MAX_CONTACTS = 5      // Hard cap on introductions only

FUNCTION removePlayer(graph, id):
    FOR each neighbor IN graph[id]:
        remove id FROM graph[neighbor]
    delete graph[id]

FUNCTION insertPlayer(graph, id):
    existing = all living players already in graph
    graph[id] = empty adjacency list

    IF count(existing) < 3:
        connect id to every player in existing
        RETURN

    edges = all edges between existing players
    IF edges is not empty:
        bestEdge = rank edges (A, B) by:
            1. Most endpoints that are outside every triangle
            2. Lowest degree(A) + degree(B)
            3. Seeded random tiebreaker
        connect id to bestEdge.A
        connect id to bestEdge.B
    ELSE:
        rank existing players by lowest degree, breaking ties by daily player order
        connect id to the first two players in that ranking

    IF totalEdges(graph) < TARGET_EDGES OR numberOfComponents(graph) > 1:
        candidates = existing players without an edge to id
        IF candidates is not empty:
            bestCandidate = rank candidates C by:
                1. In a different connected component from id
                2. Degree(C) < MAX_DEGREE_SOFT
                3. Lowest degree(C)
                4. Seeded random tiebreaker
            connect id to bestCandidate
```

The first two edges make a triangle when the existing graph contains an edge. With no existing edges, the two lowest-degree connections are the fallback. The final step adds at most one edge. It may leave the graph below 15 edges or with multiple components. Replacement can raise a player's degree above five.

## Direct messages and transfers

```text
FUNCTION canDM(graph, government, sender, recipient):
    IF sender == recipient: RETURN false
    IF recipient IN graph[sender]: RETURN true
    IF sender AND recipient both hold office: RETURN true
    RETURN false
```

DMs are free. Each sender may send one DM to each eligible recipient per day. DMs arrive at the start of the next day. Two sitting officeholders may DM each other through this rule even if they have no contact edge. Cash and goods transfers between players require a contact edge. Holding office grants no additional player transfer permissions.

DMs and public broadcasts follow the [message length and truncation rules](SPEC.md#message-lengths).

## Public broadcasts and introductions

`circulation` is the sum of living players' cash immediately before the action, excluding the Treasury. Each player may broadcast once per day to all players. The fee is burned.

```text
FUNCTION broadcastCost(circulation):
    RETURN max(3, 0.005 * circulation)

FUNCTION introduce(graph, sponsor, playerA, playerB, circulation):
    IF playerA == playerB: RETURN reject
    IF playerA NOT IN graph[sponsor]: RETURN reject
    IF playerB NOT IN graph[sponsor]: RETURN reject
    IF playerB IN graph[playerA]: RETURN reject
    IF degree(playerA) >= MAX_CONTACTS: RETURN reject
    IF degree(playerB) >= MAX_CONTACTS: RETURN reject
    IF sponsor already introduced today: RETURN reject

    cost = 0.02 * circulation
    IF sponsor cash < cost: RETURN reject

    burn cost FROM sponsor
    connect playerA to playerB permanently
    mark sponsor as having introduced today
```

The sponsor pays the fee. The two recipients do not need to consent. An unsuccessful introduction creates no edge and uses none of the sponsor's daily allowance.

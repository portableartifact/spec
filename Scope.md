# Scope

> **Draft.** This Scope sets the outer limit of the patent commitments that contributors and licensees make under the Community Specification License. It has not yet had legal review.

This Working Group develops the Portable Artifact Protocol: specifications that let an artifact hosted by one service be discovered, read, edited, versioned, exported and imported by software operated by another.

An "artifact" here means a set of files, with a history of versions, that an AI assistant or a person makes for people to open and use, such as a report, a dashboard or a small tool.

## In scope

- The data formats that describe an artifact, its files, its versions and its history.
- How an artifact is addressed, and how a client discovers an artifact and the service that hosts it.
- The operations a hosting service offers to clients for creating, reading, editing, listing, exporting and importing artifacts, and the bindings of those operations to transport protocols.
- How access to an artifact is requested, granted and represented between a hosting service and a client acting for a user.
- How conflicting edits are detected and reported.
- The portable file format used to move an artifact between services.
- How the capabilities an artifact needs at run time are declared, and the interface through which a host provides them.
- Comments and suggested changes on an artifact.
- Security and privacy requirements for hosting services and clients, to the extent needed for the items above.
- Conformance requirements and test definitions for the items above.

## Out of scope

- How any AI model generates, selects or evaluates the content of an artifact.
- The internal design of any hosting service, client or model.
- Protocols and formats that this work builds on and that are developed elsewhere, such as the Model Context Protocol, OAuth, HTTP, HTML and JSON. They are referenced here and not defined here.
- User-interface design.

Any changes of Scope are not retroactive.

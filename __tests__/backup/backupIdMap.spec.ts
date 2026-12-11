import { IdMap, buildCreateData } from "@/lib/backup/idmap";

describe("IdMap", () => {
  it("mints a fresh uuid and remembers it", () => {
    const map = new IdMap();
    const minted = map.mint("old-1");
    expect(minted).not.toBe("old-1");
    expect(minted).toMatch(/^[0-9a-f-]{36}$/);
    expect(map.get("old-1")).toBe(minted);
  });

  it("mints distinct ids for distinct rows", () => {
    const map = new IdMap();
    expect(map.mint("a")).not.toBe(map.mint("b"));
  });

  it("lets a lookup resolution overwrite with an existing row id", () => {
    const map = new IdMap();
    map.set("old-company", "existing-company");
    expect(map.get("old-company")).toBe("existing-company");
  });
});

describe("buildCreateData", () => {
  function mapWith(pairs: Record<string, string>): IdMap {
    const map = new IdMap();
    for (const [oldId, newId] of Object.entries(pairs)) map.set(oldId, newId);
    return map;
  }

  it("forces the ownership column to the session user, ignoring the file", () => {
    const map = mapWith({ "old-note": "new-note", "old-job": "new-job" });
    const data = buildCreateData(
      "Note",
      { id: "old-note", jobId: "old-job", content: "hi", userId: "ATTACKER" },
      map,
      "session-user",
    );
    expect(data.userId).toBe("session-user");
  });

  it("uses createdBy for models owned by createdBy", () => {
    const map = new IdMap();
    map.set("old-q", "new-q");
    const data = buildCreateData(
      "Question",
      { id: "old-q", question: "why", createdBy: "ATTACKER" },
      map,
      "session-user",
    );
    expect(data.createdBy).toBe("session-user");
    expect(data).not.toHaveProperty("userId");
  });

  it("rewrites the row id and every declared foreign key through the map", () => {
    const map = mapWith({
      "old-skill": "new-skill",
      "old-tag": "new-tag",
      "old-section": "new-section",
    });
    const data = buildCreateData(
      "Skill",
      {
        id: "old-skill",
        tagId: "old-tag",
        resumeSectionId: "old-section",
        order: 2,
        category: "Languages",
      },
      map,
      "u",
    );
    expect(data).toMatchObject({
      id: "new-skill",
      tagId: "new-tag",
      resumeSectionId: "new-section",
      order: 2,
      category: "Languages",
    });
  });

  it("leaves a null foreign key null", () => {
    const map = mapWith({ "old-task": "new-task", "old-type": "new-type" });
    const data = buildCreateData(
      "Task",
      { id: "old-task", activityTypeId: "old-type", title: "x" },
      map,
      "u",
    );
    expect(data.activityTypeId).toBe("new-type");

    const unmapped = buildCreateData(
      "Task",
      { id: "old-task", activityTypeId: null, title: "x" },
      map,
      "u",
    );
    expect(unmapped.activityTypeId).toBeNull();
  });

  it("nulls an optional foreign key whose target is not in the backup", () => {
    const map = mapWith({
      "old-job": "new-job",
      "old-title": "new-title",
      "old-co": "new-co",
    });
    const data = buildCreateData(
      "Job",
      {
        id: "old-job",
        jobTitleId: "old-title",
        companyId: "old-co",
        // A cover letter that is not in the file at all.
        coverLetterId: "ghost",
        description: "d",
      },
      map,
      "u",
    );
    expect(data.coverLetterId).toBeNull();
  });

  it("nulls every dangling optional contact reference instead of aborting", () => {
    const map = mapWith({ "old-contact": "new-contact" });
    const data = buildCreateData(
      "Contact",
      {
        id: "old-contact",
        name: "Pat",
        companyId: "ghost-co",
        locationId: "ghost-loc",
        workedAtCompanyId: "ghost-co",
        roleId: "ghost-role",
      },
      map,
      "u",
    );
    expect(data.companyId).toBeNull();
    expect(data.locationId).toBeNull();
    expect(data.workedAtCompanyId).toBeNull();
    expect(data.roleId).toBeNull();
  });

  it("remaps a present question folder and degrades a missing one to unfiled", () => {
    const map = mapWith({ "old-q": "new-q", "old-folder": "new-folder" });
    const remapped = buildCreateData(
      "Question",
      { id: "old-q", question: "why", folderId: "old-folder" },
      map,
      "u",
    );
    expect(remapped.folderId).toBe("new-folder");

    const degraded = buildCreateData(
      "Question",
      { id: "old-q", question: "why", folderId: "missing-folder" },
      map,
      "u",
    );
    expect(degraded.folderId).toBeNull();
  });

  it("throws when a required foreign key is dangling", () => {
    const map = mapWith({
      "old-skill": "new-skill",
      "old-section": "new-section",
    });
    expect(() =>
      buildCreateData(
        "Skill",
        { id: "old-skill", tagId: "ghost", resumeSectionId: "old-section" },
        map,
        "u",
      ),
    ).toThrow(/Skill\.tagId/);
  });

  it("nulls deferred cyclic FKs so insert can proceed before the patch pass", () => {
    const map = mapWith({
      "old-opp": "new-opp",
      "old-co": "new-co",
      "old-jd": "new-jd",
    });
    const data = buildCreateData(
      "JobOpportunity",
      {
        id: "old-opp",
        companyId: "old-co",
        currentJdVersionId: "old-jd",
        title: "Role",
      },
      map,
      "u",
    );
    expect(data.currentJdVersionId).toBeNull();
    expect(data.companyId).toBe("new-co");
    expect(JSON.stringify(data)).not.toContain("old-");
  });

  it("never leaks the backup's own ids into the created row", () => {
    const map = mapWith({
      "old-resume": "new-resume",
      "old-profile": "new-profile",
    });
    const data = buildCreateData(
      "Resume",
      { id: "old-resume", profileId: "old-profile", FileId: null, title: "CV" },
      map,
      "u",
    );
    expect(JSON.stringify(data)).not.toContain("old-");
  });
});

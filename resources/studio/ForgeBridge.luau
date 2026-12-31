--!nonstrict
-- forge-bridge-version: __FORGE_BRIDGE_VERSION__
-- forge-bridge-template: 20
-- Forge Bridge: the Studio side of RBX Forge's "Studio check". RBX Forge writes this plugin into the
-- local Plugins folder; it polls Forge on localhost for jobs. A job plays a VFX Lab effect, an
-- Animation Lab clip or an Ability Composer move on a small stage in front of a fixed camera, while
-- Forge records the Studio window and keeps the frames at the key beats for its critic.
--
-- Thumbnail Lab snapshot jobs build no stage and leave the camera alone: they only find the viewport
-- (key colour) and let Forge grab the view the user framed.
--
-- Everything it creates is removed after each job and the camera is put back. It never runs in play
-- mode and only talks to localhost. Studio asks once to allow HTTP requests to localhost and to allow
-- script injection (it creates the job's ModuleScripts from Forge's Luau).
--
-- Forge Sync (plugin version 2; 3 adds the unsynced-reference report; 5 watches for late roots): in edit mode the plugin also streams the scripts and instances under
-- the project's Rojo-mapped roots to Forge (a chunked snapshot, then debounced change events), so Forge
-- can reconcile Studio with disk before Rojo serves. Sync only reads the DataModel.
-- Version 5 adds the Game-tab outline: names and classes (no properties but a few asset ids) of what
-- else sits in the services the project maps, e.g. ReplicatedStorage.Assets, so Forge can show
-- Studio-only instances. Debounced, capped, and re-sent only when it changed.
-- Version 7: the outline keeps up with deletes (it is no longer starved by a busy change stream, and a
-- session Forge forgot starts over instead of failing quietly), and the one write the plugin makes to
-- the place: "Delete in Studio" from the Game tab, which the user confirms in Forge. It removes one
-- Studio-only instance (never a service, a Rojo-mapped root or anything Forge Sync streams to files)
-- inside a ChangeHistoryService recording, so Ctrl+Z in Studio brings it back.
-- Version 8: place linking. Forge only syncs a place linked to the open project (its PlaceId in the
-- project's servePlaceIds, or linked in Forge's Source Control). The config request carries a random
-- id per plugin run (probe) and, for an unpublished place, the ServerStorage attribute ForgeSyncLink.
-- When the user links an unpublished place in Forge, the config answer carries stampLink: the plugin
-- sets that attribute (saved with the place) and asks again. Nothing else is written.
-- Version 9: a renamed, moved or removed instance carries exactly its own subtree in the sync stream.
-- Earlier versions re-pathed and forgot by path, so after Studio's Ctrl+D (a same-name copy) and a
-- rename of the copy the original's scripts were tracked under the copy's new name: edits to them
-- reached disk late or not at all, and the copy's children never did.
-- Version 10: the Model Lab's "Build in Studio" job. It requires the job's Build module (a block-model
-- script next to its BlockyKit module), builds one Model in Workspace in front of the camera inside a
-- ChangeHistoryService recording (Ctrl+Z removes it) and selects it. With a guard path it hands that
-- existing guard Model to the script, which copies its gameplay pieces; nothing else is changed.
-- Version 11: telling same-name places apart (every unpublished place is "Place1"). The config request
-- carries a small fingerprint (Workspace's top-level names, a script count); when the user presses
-- Identify for an unlinked place in Forge, the config answer carries identify: the plugin shows that
-- label in a banner over this window's viewport for a few seconds (CoreGui, never saved with the place)
-- and prints it to Output. Nothing in the place is changed or selected.
-- Version 12: each poll says which Forge Sync session this window holds (sync=<token>, empty while it
-- has none) with its run id and, unpublished, its ForgeSyncLink. When Forge has no live session for a
-- linked place's window (Forge or the project restarted, or the session expired while Studio was busy),
-- the poll answer carries resync and the plugin starts its check again at once. Before, an idle window
-- only found out on its next edit, so a place could sit unchecked (and rojo serve unheld or held for it)
-- for hours while its Studio drifted behind disk.
-- Version 13: sync only ever reads the Edit DataModel. The plugin does not start in a playtest
-- DataModel (RunService:IsRunning() or not RunService:IsEdit(); the first alone can miss a play copy
-- loaded before its simulation starts), pauses its sync while this DataModel runs (Run mode) and sends
-- a fresh snapshot afterwards, and says which DataModel it is in (mode=edit) with every config request,
-- snapshot and change batch, so Forge refuses anything else. A playtest copy is the place as it was
-- when the test started: synced, its stale scripts were read as Studio edits and written over newer
-- files on disk. It also prints why Forge does not sync this window when that reason changes (e.g.
-- another window with the same place already syncs it).
-- Version 14: insert jobs. When the user turns on "Insert models dropped in the inbox" in Forge, an
-- agent's <id>.insert.json puts a Roblox model file (.rbxm / .rbxmx) from Forge's model inbox into this
-- place: Forge serves the file's bytes on this same localhost channel (a plugin cannot read files),
-- SerializationService:DeserializeInstancesAsync turns them into instances (for an .rbxmx Studio will
-- not read, Forge's own reading of the XML is built with Instance.new), and they are parented under
-- the job's parent inside one ChangeHistoryService recording, so Ctrl+Z removes them (and brings back
-- what "replace" removed).
-- Version 18: Team sync. In a Team Create place each poll also says who else is in the place
-- (tc=1&tm=<names>) and who holds Rojo's own sync lock (ServerStorage.__Rojo_SessionLock, the
-- ObjectValue Rojo's Studio plugin uses so only one person per Team Create place syncs): rl=<name> for
-- someone else, rm=1 for this person. When someone else holds it, this person's Rojo is refused, so
-- Forge sends their disk edits to Studio through this plugin (the Forge Direct Sync push batches) and
-- two people can sync one place at once. The plugin only reads the lock; it never takes or clears it.
-- Version 19: talks to http://localhost instead of http://127.0.0.1. Studio 0.751 (December 2026) refuses
-- plugin requests to literal private addresses ("Request to private/reserved IP addresses is not
-- allowed") and shows nothing in Output. A refusal other than "Forge is not running" is now printed once.
-- Version 20: text JSON cannot hold no longer stops the sync. HttpService:JSONEncode refuses a string that
-- is not UTF-8 ("Can't convert to JSON"), and effect plugins keep packed curves in string attributes, so
-- one such effect under a mapped root failed every snapshot of the place. Those values now go as Rojo's
-- { BinaryString = base64 }, byte for byte. A name, tag or script that is not UTF-8 is left in Studio and
-- named in Output. An encoding failure is no longer taken for "Forge is not running" (which retried at
-- once, over and over, until Studio's HTTP limit), and the same failure is printed once.
--
-- Roblox APIs used (Creator Hub): HttpService:RequestAsync, KeyframeSequenceProvider:
-- RegisterKeyframeSequence, Animator:LoadAnimation / StepAnimations (edit-mode preview),
-- Players:CreateHumanoidModelFromDescription, Camera.CFrame / FieldOfView, ChangeHistoryService:
-- TryBeginRecording / FinishRecording, SerializationService:DeserializeInstancesAsync (v14).

local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local Players = game:GetService("Players")
local Lighting = game:GetService("Lighting")
local CoreGui = game:GetService("CoreGui")
local ServerStorage = game:GetService("ServerStorage")
local KeyframeSequenceProvider = game:GetService("KeyframeSequenceProvider")
local CollectionService = game:GetService("CollectionService")
local ChangeHistoryService: any = nil
pcall(function()
	ChangeHistoryService = game:GetService("ChangeHistoryService")
end)

-- Edit mode only (v13): never a playtest DataModel (Play: server and client copies; Run).
local function isEditMode(): boolean
	if RunService:IsRunning() then
		return false
	end
	local ok, edit = pcall(function()
		return RunService:IsEdit()
	end)
	return not ok or edit == true
end

if not isEditMode() then
	return
end

local URL = "http://localhost:__FORGE_PORT__/forge-bridge"
local VERSION = tonumber("__FORGE_BRIDGE_VERSION__") or 0
local SETTING = "ForgeBridgeEnabled"
local RETRY_SECONDS = 3
local STAGE_ORIGIN = CFrame.new(0, 1500, 0)

local toolbar = plugin:CreateToolbar("RBX Forge")
local button = toolbar:CreateButton("Forge Bridge", "Let RBX Forge play effects, animations and moves here for its Studio check", "")
button.ClickableWhenViewportHidden = true

local enabled = plugin:GetSetting(SETTING) ~= false
local alive = true
local connected = false
local refusal = ""
button:SetActive(enabled)

button.Click:Connect(function()
	enabled = not enabled
	plugin:SetSetting(SETTING, enabled)
	button:SetActive(enabled)
	print(if enabled then "[Forge Bridge] on" else "[Forge Bridge] off")
end)

local function request(method: string, path: string, body: any?): (boolean, any)
	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = URL .. path,
			Method = method,
			-- A string is JSON already (syncPost).
			Body = if type(body) == "string" then body elseif body ~= nil then HttpService:JSONEncode(body) else nil,
			Headers = if body ~= nil then { ["Content-Type"] = "application/json" } else nil,
		})
	end)
	if not ok or not response.Success then
		return false, if ok then response.StatusCode else response
	end
	local decoded = nil
	pcall(function()
		decoded = HttpService:JSONDecode(response.Body)
	end)
	return true, decoded
end

local function frames(n: number)
	for _ = 1, n do
		RunService.Heartbeat:Wait()
	end
end

-- ------------------------------------------------------------ building

local function buildModules(list: { any }, parent: Instance)
	for _, m in list do
		local inst = Instance.new(if m.className == "Folder" then "Folder" else "ModuleScript")
		inst.Name = m.name
		if inst:IsA("ModuleScript") then
			(inst :: ModuleScript).Source = m.source or "return nil"
		end
		if m.children then
			buildModules(m.children, inst)
		end
		inst.Parent = parent
	end
end

local function propValue(p: any): any
	local v = p.v
	if p.t == "cframe" then
		return CFrame.new(table.unpack(v))
	elseif p.t == "vector3" then
		return Vector3.new(v[1], v[2], v[3])
	elseif p.t == "color3" then
		return Color3.new(v[1], v[2], v[3])
	end
	return v
end

local function buildInstance(data: any, parent: Instance?): Instance
	local inst = Instance.new(data.className)
	inst.Name = data.name
	for key, p in data.props or {} do
		pcall(function()
			(inst :: any)[key] = propValue(p)
		end)
	end
	for _, child in data.children or {} do
		buildInstance(child, inst)
	end
	if parent then
		inst.Parent = parent
	end
	return inst
end

local function pathOf(inst: Instance): { string }
	local names = {}
	local node: Instance? = inst
	while node and node ~= game do
		table.insert(names, 1, node.Name)
		node = node.Parent
	end
	return names
end

-- CoreGui keeps the job out of the saved place and out of Rojo / studio-sync; ServerStorage is the
-- fallback when CoreGui refuses the folder.
local function jobFolder(): Folder
	local folder = Instance.new("Folder")
	folder.Name = "ForgeBridgeJob"
	local ok = pcall(function()
		folder.Parent = CoreGui
	end)
	if not ok then
		folder.Parent = ServerStorage
	end
	return folder
end

local function makeRig(rigType: string): Model
	local ok, rig = pcall(function()
		local description = Instance.new("HumanoidDescription")
		return Players:CreateHumanoidModelFromDescriptionAsync(description, if rigType == "R6" then Enum.HumanoidRigType.R6 else Enum.HumanoidRigType.R15)
	end)
	if not ok or not rig then
		error("could not create the " .. rigType .. " dummy (" .. tostring(rig) .. ")")
	end
	rig.Name = "ForgeDummy"
	local root = rig:FindFirstChild("HumanoidRootPart")
	if root and root:IsA("BasePart") then
		root.Anchored = true
	end
	return rig
end

local function part(name: string, size: Vector3, cframe: CFrame, color: Color3, parent: Instance): Part
	local p = Instance.new("Part")
	p.Name = name
	p.Size = size
	p.CFrame = cframe
	p.Color = color
	p.Material = Enum.Material.SmoothPlastic
	p.Anchored = true
	p.CanCollide = false
	p.CastShadow = false
	p.Locked = true
	p.TopSurface = Enum.SurfaceType.Smooth
	p.BottomSurface = Enum.SurfaceType.Smooth
	p.Parent = parent
	return p
end

local function buildStage(job: any): (Model, Model)
	local stage = Instance.new("Model")
	stage.Name = "ForgeBridgeStage"
	part("Floor", Vector3.new(80, 1, 80), STAGE_ORIGIN * CFrame.new(0, -0.5, 0), Color3.fromRGB(32, 35, 40), stage)
	part("Backdrop", Vector3.new(160, 90, 1), STAGE_ORIGIN * CFrame.new(0, 30, 45), Color3.fromRGB(14, 16, 19), stage)
	local rig = makeRig(job.rig)
	local cf, size = rig:GetBoundingBox()
	local lift = (cf.Position.Y - size.Y / 2) - rig:GetPivot().Position.Y
	rig:PivotTo(STAGE_ORIGIN * CFrame.new(0, -lift, 0))
	rig.Parent = stage
	stage.Parent = workspace
	return stage, rig
end

-- ------------------------------------------------------------ view

local LIGHTING_KEYS = { "ClockTime", "Brightness", "ExposureCompensation", "GlobalShadows" }

local function saveView(): any
	local camera = workspace.CurrentCamera
	local lighting = {}
	for _, key in LIGHTING_KEYS do
		lighting[key] = (Lighting :: any)[key]
	end
	return { cframe = camera.CFrame, focus = camera.Focus, fov = camera.FieldOfView, lighting = lighting }
end

local function setView(job: any)
	local camera = workspace.CurrentCamera
	local c = job.camera
	local pos = STAGE_ORIGIN * Vector3.new(c.pos[1], c.pos[2], c.pos[3])
	local target = STAGE_ORIGIN * Vector3.new(c.target[1], c.target[2], c.target[3])
	camera.FieldOfView = c.fov
	camera.CFrame = CFrame.lookAt(pos, target)
	camera.Focus = CFrame.new(target)
	-- Neutral daylight so every check is lit the same way (restored after the job).
	Lighting.ClockTime = 14
	Lighting.Brightness = 2
	Lighting.ExposureCompensation = 0
	Lighting.GlobalShadows = true
end

local function restoreView(saved: any)
	if not saved then
		return
	end
	local camera = workspace.CurrentCamera
	pcall(function()
		camera.FieldOfView = saved.fov
		camera.CFrame = saved.cframe
		camera.Focus = saved.focus
	end)
	for key, value in saved.lighting do
		pcall(function()
			(Lighting :: any)[key] = value
		end)
	end
end

-- ------------------------------------------------------------ jobs

local function post(job: any, event: any): any
	local ok, answer = request("POST", "/event/" .. job.id, event)
	if not ok then
		error("RBX Forge stopped answering (" .. tostring(answer) .. ")")
	end
	if type(answer) == "table" and answer.abort then
		error("RBX Forge cancelled the check: " .. tostring(answer.reason or "timeout"))
	end
	return answer
end

local function ping(): number
	local t = os.clock()
	request("GET", "/ping")
	return (os.clock() - t) * 1000
end

local function calibrate(job: any)
	local gui = Instance.new("ScreenGui")
	gui.Name = "ForgeBridgeKey"
	gui.IgnoreGuiInset = true
	gui.DisplayOrder = 100000
	local fill = Instance.new("Frame")
	fill.Size = UDim2.fromScale(1, 1)
	fill.BorderSizePixel = 0
	fill.BackgroundColor3 = Color3.fromRGB(job.key[1], job.key[2], job.key[3])
	fill.Parent = gui
	gui.Parent = CoreGui
	frames(4)
	local ok, err = pcall(post, job, { type = "calibrate" })
	gui:Destroy()
	frames(3)
	if not ok then
		error(err, 0)
	end
end

local function loadTrack(job: any, rig: Model): (AnimationTrack?, Animator?, string?)
	if not job.sequence then
		return nil, nil, nil
	end
	local humanoid = rig:FindFirstChildOfClass("Humanoid")
	if not humanoid then
		error("the dummy has no Humanoid")
	end
	local animator = humanoid:FindFirstChildOfClass("Animator") or Instance.new("Animator")
	animator.Parent = humanoid
	local sequence = buildInstance(job.sequence) :: KeyframeSequence
	local id = KeyframeSequenceProvider:RegisterKeyframeSequence(sequence)
	local animation = Instance.new("Animation")
	animation.AnimationId = id
	return (animator :: Animator):LoadAnimation(animation), animator :: Animator, id
end

local function runStepped(job: any, rig: Model)
	local track, animator = loadTrack(job, rig)
	if not track or not animator then
		error("the job has no animation")
	end
	track:Play(0, 1, 0)
	for i, beat in job.beats do
		track.TimePosition = math.clamp(beat.t, 0, math.max(0, track.Length - 1e-3))
		animator:StepAnimations(0)
		frames(3)
		post(job, { type = "beat", index = i - 1, t = beat.t })
	end
	track:Stop(0)
	post(job, { type = "done", marks = {} })
end

local function runRealtime(job: any, folder: Folder, stage: Model, rig: Model)
	local module = folder:FindFirstChild(job.entry)
	if not module then
		error("the job has no module " .. tostring(job.entry))
	end
	local marks = {}
	local t0 = 0
	local function mark(label: string)
		table.insert(marks, { label = label, t = os.clock() - t0 })
	end
	local play
	local stepper: RBXScriptConnection? = nil
	if job.kind == "ability" then
		local runner = require(folder:FindFirstChild("AbilityRunner") :: ModuleScript) :: any
		local vfx = folder:FindFirstChild(job.vfxFolder or "VFX")
		if vfx then
			runner.VfxPath = pathOf(vfx)
		end
		local move = require(module :: ModuleScript) :: any
		local _, animator, id = loadTrack(job, rig)
		if move.Animation and id then
			move.Animation.Id = id
		end
		if animator then
			-- Edit mode does not advance animations by itself; step them every frame.
			stepper = RunService.Heartbeat:Connect(function(dt)
				animator:StepAnimations(dt)
			end)
		end
		play = function()
			move.play(rig, { camera = false, vfxParent = stage, onMarker = mark })
		end
	else
		local effect = require(module :: ModuleScript) :: any
		play = function()
			effect.play(STAGE_ORIGIN, stage, { onStage = mark })
		end
	end
	post(job, { type = "ready" })
	local rtt = ping()
	t0 = os.clock()
	local ok, err = pcall(play)
	if not ok then
		if stepper then
			stepper:Disconnect()
		end
		error(err, 0)
	end
	post(job, { type = "start", elapsed = os.clock() - t0, rtt = rtt })
	local finish = t0 + job.duration + math.min(job.linger or 0, 2) + 0.3
	while os.clock() < finish do
		RunService.Heartbeat:Wait()
	end
	if stepper then
		stepper:Disconnect()
	end
	post(job, { type = "done", marks = marks })
end

-- Thumbnail Lab: capture the viewport exactly as the user framed it (no stage, camera untouched).
-- The selection is cleared for the capture so selection boxes do not end up in the thumbnail.
local function runSnapshot(job: any)
	local Selection = game:GetService("Selection")
	local selected = Selection:Get()
	Selection:Set({})
	local ok, err = pcall(function()
		if job.calibrate then
			calibrate(job)
		end
		for i, beat in job.beats do
			frames(3)
			post(job, { type = "beat", index = i - 1, t = beat.t })
		end
		post(job, { type = "done", marks = {} })
	end)
	Selection:Set(selected)
	if not ok then
		error(err, 0)
	end
end

local function runJob(job: any)
	if job.version ~= 1 then
		pcall(post, job, { type = "error", message = "this Forge Bridge plugin is outdated; reinstall it from RBX Forge" })
		return
	end
	local saved = nil
	local stage: Model? = nil
	local folder: Folder? = nil
	local ok, err = pcall(function()
		post(job, { type = "accepted" })
		if job.kind == "snapshot" then
			runSnapshot(job)
			return
		end
		folder = jobFolder()
		buildModules(job.modules or {}, folder :: Folder)
		saved = saveView()
		local s, rig = buildStage(job)
		stage = s
		setView(job)
		frames(5)
		if job.calibrate then
			calibrate(job)
		end
		if job.mode == "stepped" then
			runStepped(job, rig)
		else
			runRealtime(job, folder :: Folder, s, rig)
		end
	end)
	if stage then
		stage:Destroy()
	end
	if folder then
		folder:Destroy()
	end
	restoreView(saved)
	if not ok then
		warn("[Forge Bridge] " .. tostring(err))
		pcall(post, job, { type = "error", message = tostring(err) })
	end
end

-- ------------------------------------------------------------ Forge Sync
--
-- Protocol: src/shared/sync/protocol.ts. Reads LuaSourceContainer.Source, which is the committed
-- source; with Collaborative Editing drafts the editor text can differ and is only reachable through
-- ScriptEditorService:GetEditorSource ("The edit-time source is not always consistent with the
-- Script.Source property", Creator Hub, ScriptEditorService). Drafts stay local until committed, so
-- Forge never writes someone's unfinished draft to disk.
--
-- An unpublished place (PlaceId 0) cannot be in Team Create, so it has no drafts: there the editor
-- text is the script, and the plugin also listens to ScriptEditorService.TextDocumentDidChange and
-- reads GetEditorSource, so a script typed in the Script Editor reaches Forge even when Studio has
-- not written Script.Source yet.
--
-- Mapped roots that do not exist yet (a fresh place before Rojo has connected and built
-- StarterPlayerScripts.Client and the rest) are checked every few seconds; when one appears the
-- plugin sends a fresh snapshot, so its scripts are watched from then on.
--
-- Cost: no per-frame work. One Changed (+ AttributeChanged) connection per mapped instance, two
-- connections per root, a 10 Hz check of a dirty flag, and a walk that yields every few hundred
-- instances when a snapshot is taken.

local SYNC_DEBOUNCE = 0.3
local SYNC_MAX_WAIT = 2
local SYNC_CHUNK_BYTES = 180 * 1024
local SYNC_MAX_SOURCE = 2 * 1024 * 1024
local SYNC_MAX_NODES = 50000
local SYNC_MAX_CHANGE_BYTES = 4 * 1024 * 1024
local SYNC_YIELD_EVERY = 300
local SYNC_RECHECK_OFF = 5
-- Place linking (v8): the attribute an unpublished place keeps its Forge link id in, and this run's id.
local LINK_ATTRIBUTE = "ForgeSyncLink"
local SYNC_PROBE = HttpService:GenerateGUID(false)
local SYNC_RECHECK_OLD = 120
local SYNC_ROOT_RECHECK = 2
-- Wally packages and the bridge's own job instances never sync.
local SYNC_SKIP_NAMES = {
	Packages = true,
	ServerPackages = true,
	DevPackages = true,
	_Index = true,
	ForgeBridgeJob = true,
	ForgeBridgeStage = true,
}

-- Non-script properties Forge writes into Rojo .model.json files (only values that differ from a
-- fresh Instance.new are sent). Checked with IsA, so subclasses pick up their bases' entries.
local SYNC_PROPS: { { any } } = {
	{ "ValueBase", { "Value" } },
	{ "Animation", { "AnimationId" } },
	{
		"Sound",
		{ "SoundId", "Volume", "Looped", "PlaybackSpeed", "RollOffMaxDistance", "RollOffMinDistance", "RollOffMode", "PlayOnRemove", "TimePosition" },
	},
	{
		"ParticleEmitter",
		{
			"Enabled", "Texture", "Color", "Transparency", "Size", "Squash", "Lifetime", "Rate", "Speed", "SpreadAngle",
			"Rotation", "RotSpeed", "Acceleration", "Drag", "LightEmission", "LightInfluence", "Brightness", "ZOffset",
			"EmissionDirection", "LockedToPart", "Orientation", "Shape", "ShapeStyle", "ShapeInOut", "ShapePartial",
			"TimeScale", "VelocityInheritance", "WindAffectsDrag", "FlipbookLayout", "FlipbookMode", "FlipbookFramerate",
			"FlipbookStartRandom",
		},
	},
	{
		"Trail",
		{ "Enabled", "Texture", "Color", "Transparency", "Lifetime", "MinLength", "MaxLength", "WidthScale", "LightEmission", "LightInfluence", "Brightness", "FaceCamera", "TextureLength", "TextureMode" },
	},
	{
		"Beam",
		{ "Enabled", "Texture", "Color", "Transparency", "Width0", "Width1", "CurveSize0", "CurveSize1", "Segments", "LightEmission", "LightInfluence", "Brightness", "FaceCamera", "TextureLength", "TextureMode", "TextureSpeed", "ZOffset" },
	},
	{ "Attachment", { "CFrame", "Visible" } },
	{ "Light", { "Enabled", "Brightness", "Color", "Shadows" } },
	{ "PointLight", { "Range" } },
	{ "SpotLight", { "Range", "Angle", "Face" } },
	{ "SurfaceLight", { "Range", "Angle", "Face" } },
	{ "Decal", { "Texture", "Color3", "Transparency", "Face", "ZIndex" } },
	{ "Texture", { "StudsPerTileU", "StudsPerTileV", "OffsetStudsU", "OffsetStudsV" } },
	{ "Highlight", { "Enabled", "FillColor", "FillTransparency", "OutlineColor", "OutlineTransparency", "DepthMode" } },
	{
		"BasePart",
		{ "Size", "CFrame", "Anchored", "CanCollide", "CanQuery", "CanTouch", "CastShadow", "Transparency", "Color", "Material", "Reflectance", "Massless" },
	},
	{ "SpecialMesh", { "MeshType", "MeshId", "TextureId", "Scale", "Offset", "VertexColor" } },
	{ "Model", { "LevelOfDetail", "ModelStreamingMode" } },
}

-- Game-tab outline (plugin version 5).
local OUTLINE_DEBOUNCE = 1.5
local OUTLINE_MAX_WAIT = 10
-- Renames do not fire DescendantAdded/Removing: a rescan catches them (sent only when changed).
local OUTLINE_RESCAN = 30
local OUTLINE_DEPTH = 12
local OUTLINE_SKIP_CLASSES: { [string]: boolean } = { Camera = true, Terrain = true, Players = true }
-- A few asset ids shown in the Game tab (strings only; read with pcall).
local OUTLINE_PROPS: { { any } } = {
	{ "Animation", "AnimationId" },
	{ "Sound", "SoundId" },
	{ "MeshPart", "MeshId" },
	{ "SpecialMesh", "MeshId" },
	{ "Decal", "Texture" },
	{ "ImageLabel", "Image" },
	{ "ImageButton", "Image" },
}

-- Instance-reference properties (Creator Hub API: ObjectValue.Value, JointInstance / WeldConstraint /
-- NoCollisionConstraint Part0/Part1, Constraint / Beam / Trail Attachment0/Attachment1,
-- Model.PrimaryPart). Forge Sync does not write references to disk; it only reports where they are
-- set, so Forge can tell the user they stay in Studio.
local SYNC_REF_PROPS: { { any } } = {
	{ "ObjectValue", { "Value" } },
	{ "JointInstance", { "Part0", "Part1" } },
	{ "WeldConstraint", { "Part0", "Part1" } },
	{ "NoCollisionConstraint", { "Part0", "Part1" } },
	{ "Constraint", { "Attachment0", "Attachment1" } },
	{ "Beam", { "Attachment0", "Attachment1" } },
	{ "Trail", { "Attachment0", "Attachment1" } },
	{ "Model", { "PrimaryPart" } },
}
local SYNC_MAX_REFS = 200

type Known = { id: string, path: { string }, key: string }

local sync = {
	wanted = true, -- start (or restart) at the next loop turn
	retryAt = 0,
	waitingForForge = false, -- Forge was unreachable: the poll loop restarts us when it answers again
	offReason = nil :: string?, -- the last reason Forge gave for not syncing this window (printed once)
	paused = false, -- v13: this DataModel is running (Run mode): no sync until it stops
	applyingPush = false, -- v15: true while Forge Direct Sync writes pushed edits into Studio (blocks echo)
	starting = false, -- v15: true while startSync() is fetching config/snapshot
	pushPending = false, -- v15: true when Forge reported queued disk->Studio push batches
	lastPushPoll = 0,
	session = nil :: string?,
	generation = 0,
	roots = {} :: { Instance },
	-- Config roots not in the DataModel yet (checked every SYNC_ROOT_RECHECK seconds).
	missing = {} :: { { string } },
	rootCheckAt = 0,
	skip = {} :: { string },
	known = {} :: { [Instance]: Known },
	conns = {} :: { [Instance]: { RBXScriptConnection } },
	rootConns = {} :: { RBXScriptConnection },
	touched = {} :: { [Instance]: { [string]: boolean } },
	refs = {} :: { [Instance]: string }, -- set reference properties, comma-joined
	refsDirty = false,
	dirty = false,
	firstTouch = 0,
	lastTouch = 0,
	-- Game-tab outline: containers to walk, node cap, change flags and the last body sent.
	outline = {} :: { Instance },
	outlineMax = 0,
	outlineDirty = false,
	outlineFirst = 0,
	outlineLast = 0,
	outlineScan = 0,
	outlineSent = nil :: string?,
	lastFailure = nil :: string?, -- v20: printed once until a snapshot goes through
}
-- Ids stay the same for an instance for the whole Studio session, across re-snapshots.
local syncIds: { [Instance]: string } = setmetatable({}, { __mode = "k" }) :: any
local syncNextId = 0
local classProps: { [string]: { string } } = {}
local classDefaults: { [string]: { [string]: any } | false } = {}
local classRefProps: { [string]: { string } } = {}

local function pathKey(path: { string }, last: number?): string
	return table.concat(path, "\0", 1, last or #path)
end

local function underKey(key: string, prefix: string): boolean
	return key == prefix or string.sub(key, 1, #prefix + 1) == prefix .. "\0"
end

local function syncPlace(): any
	return { placeId = game.PlaceId, gameId = game.GameId, name = game.Name }
end

-- v13: which DataModel this is ("edit", or "run" / "play" while it simulates). Forge syncs only "edit".
local function syncMode(): string
	if isEditMode() then
		return "edit"
	end
	local ok, run = pcall(function()
		return RunService:IsRunMode()
	end)
	return if ok and run then "run" else "play"
end

local function idFor(inst: Instance): string
	local id = syncIds[inst]
	if not id then
		syncNextId += 1
		id = tostring(syncNextId)
		syncIds[inst] = id
	end
	return id
end

-- v20: what HttpService:JSONEncode accepts as a string: UTF-8 without surrogates (checked against Studio
-- 0.751; utf8.len alone lets surrogates, ED A0..BF, through).
local function isText(s: string): boolean
	return utf8.len(s) ~= nil and not string.find(s, "\237[\160-\191]")
end

-- Says once per instance and reason what stays in Studio because it is not text.
local notedText: { [Instance]: { [string]: boolean } } = setmetatable({}, { __mode = "k" }) :: any
local function noteNotText(inst: Instance, what: string)
	local seen = notedText[inst]
	if not seen then
		seen = {}
		notedText[inst] = seen
	end
	if seen[what] then
		return
	end
	seen[what] = true
	local where = string.gsub(table.concat(pathOf(inst), "."), "[^\32-\126]", "?")
	warn("[Forge Bridge] Forge Sync: " .. string.sub(where, 1, 300) .. ": " .. what .. "; it stays in Studio only")
end

local B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local function toBase64(s: string): string
	local out = {}
	for i = 1, #s, 3 do
		local a, b, c = string.byte(s, i, i + 2)
		local n = a * 65536 + (b or 0) * 256 + (c or 0)
		local function digit(shift: number): string
			local k = bit32.band(bit32.rshift(n, shift), 63) + 1
			return string.sub(B64_ALPHABET, k, k)
		end
		table.insert(out, digit(18) .. digit(12) .. (if b then digit(6) else "=") .. (if c then digit(0) else "="))
	end
	return table.concat(out)
end

-- The instance path when it is inside a mapped root and not skipped, else nil.
local function syncPath(inst: Instance): { string }?
	local root: Instance? = nil
	for _, r in sync.roots do
		if inst == r or inst:IsDescendantOf(r) then
			root = r
			break
		end
	end
	if not root then
		return nil
	end
	local node: Instance? = inst
	while node and node ~= root do
		if SYNC_SKIP_NAMES[node.Name] or node.Name == "" then
			return nil
		end
		if not isText(node.Name) then
			noteNotText(node, "its name is not valid text (UTF-8)")
			return nil
		end
		node = node.Parent
	end
	local path = pathOf(inst)
	local key = pathKey(path)
	for _, s in sync.skip do
		if underKey(key, s) then
			return nil
		end
	end
	return path
end

local function finite(n: number): boolean
	return n == n and n ~= math.huge and n ~= -math.huge
end

-- Rojo's explicit property syntax (rojo.space/docs/v7/properties): { "<Type>": value }. Strings,
-- numbers and booleans stay plain (Rojo infers String/Content/Float64/Bool from the property).
local function encodeValue(v: any): any
	local t = typeof(v)
	if t == "string" then
		return if isText(v) then v else { BinaryString = toBase64(v) }
	elseif t == "boolean" then
		return v
	elseif t == "number" then
		return if finite(v) then v else nil
	elseif t == "EnumItem" then
		return { Enum = v.Value }
	elseif t == "Vector3" then
		return { Vector3 = { v.X, v.Y, v.Z } }
	elseif t == "Vector2" then
		return { Vector2 = { v.X, v.Y } }
	elseif t == "Color3" then
		return { Color3 = { v.R, v.G, v.B } }
	elseif t == "BrickColor" then
		return { BrickColor = v.Number }
	elseif t == "NumberRange" then
		return { NumberRange = { v.Min, v.Max } }
	elseif t == "UDim" then
		return { UDim = { v.Scale, v.Offset } }
	elseif t == "UDim2" then
		return { UDim2 = { { v.X.Scale, v.X.Offset }, { v.Y.Scale, v.Y.Offset } } }
	elseif t == "CFrame" then
		local x, y, z, r00, r01, r02, r10, r11, r12, r20, r21, r22 = v:GetComponents()
		return { CFrame = { position = { x, y, z }, orientation = { { r00, r01, r02 }, { r10, r11, r12 }, { r20, r21, r22 } } } }
	elseif t == "ColorSequence" then
		local points = {}
		for _, k in v.Keypoints do
			table.insert(points, { time = k.Time, color = { k.Value.R, k.Value.G, k.Value.B } })
		end
		return { ColorSequence = { keypoints = points } }
	elseif t == "NumberSequence" then
		local points = {}
		for _, k in v.Keypoints do
			table.insert(points, { time = k.Time, value = k.Value, envelope = k.Envelope })
		end
		return { NumberSequence = { keypoints = points } }
	end
	return nil -- Instance refs and other types are not synced
end

-- encodeValue for one property or attribute; a binary value over Forge's per-value limit is left out.
local SYNC_MAX_BINARY = 48 * 1024
local function encodeFor(inst: Instance, name: string, v: any): any
	if type(v) == "string" and #v > SYNC_MAX_BINARY and not isText(v) then
		noteNotText(inst, name .. " holds more than 48 KB of binary data")
		return nil
	end
	return encodeValue(v)
end

local function propsFor(inst: Instance): { string }
	local list = classProps[inst.ClassName]
	if list then
		return list
	end
	list = {}
	for _, entry in SYNC_PROPS do
		if inst:IsA(entry[1]) then
			for _, name in entry[2] do
				table.insert(list, name)
			end
		end
	end
	classProps[inst.ClassName] = list
	return list
end

local function refPropsFor(inst: Instance): { string }
	local list = classRefProps[inst.ClassName]
	if list then
		return list
	end
	list = {}
	for _, entry in SYNC_REF_PROPS do
		if inst:IsA(entry[1]) then
			for _, name in entry[2] do
				table.insert(list, name)
			end
		end
	end
	classRefProps[inst.ClassName] = list
	return list
end

-- Re-reads which reference properties of a known instance are set; marks the list dirty on a change.
local function updateRefs(inst: Instance)
	local set = {}
	if sync.known[inst] then
		for _, name in refPropsFor(inst) do
			local ok, value = pcall(function()
				return (inst :: any)[name]
			end)
			if ok and typeof(value) == "Instance" then
				table.insert(set, name)
			end
		end
	end
	local joined = if #set > 0 then table.concat(set, ",") else nil
	if sync.refs[inst] ~= joined then
		sync.refs[inst] = joined
		sync.refsDirty = true
	end
end

-- The reported list ({ path, property }, capped) and the uncapped count.
local function refList(): ({ any }, number)
	local list, total = {}, 0
	for inst, joined in sync.refs do
		local known = sync.known[inst]
		if known then
			for _, name in string.split(joined, ",") do
				total += 1
				if #list < SYNC_MAX_REFS then
					table.insert(list, { path = known.path, property = name })
				end
			end
		end
	end
	return list, total
end

local function defaultsFor(inst: Instance, props: { string }): { [string]: any }?
	local cached = classDefaults[inst.ClassName]
	if cached ~= nil then
		return if cached then cached else nil
	end
	local ok, fresh = pcall(Instance.new, inst.ClassName)
	if not ok then
		classDefaults[inst.ClassName] = false
		return nil
	end
	local values = {}
	for _, name in props do
		pcall(function()
			values[name] = (fresh :: any)[name]
		end)
	end
	fresh:Destroy()
	classDefaults[inst.ClassName] = values
	return values
end

local scriptEditor: any = nil
pcall(function()
	scriptEditor = game:GetService("ScriptEditorService")
end)

-- The script's text: the editor's text in an unpublished place (no Team Create, so no drafts),
-- otherwise the committed Source.
local function scriptSource(inst: Instance): (boolean, any)
	if game.PlaceId == 0 and scriptEditor then
		local ok, text = pcall(function()
			return scriptEditor:GetEditorSource(inst)
		end)
		if ok and type(text) == "string" then
			return true, text
		end
	end
	return pcall(function()
		return (inst :: any).Source
	end)
end

local function buildNode(inst: Instance, path: { string }): any
	local node: any = { id = idFor(inst), path = path, className = inst.ClassName }
	if inst:IsA("LuaSourceContainer") then
		local ok, source = scriptSource(inst)
		if ok and type(source) == "string" then
			if #source > SYNC_MAX_SOURCE then
				node.oversize = true
			elseif not isText(source) then
				node.oversize = true -- Forge leaves its file alone
				noteNotText(inst, "its source is not valid text (UTF-8)")
			else
				node.source = source
			end
		end
		if inst.ClassName == "Script" then
			local context = (inst :: Script).RunContext
			if context ~= Enum.RunContext.Legacy then
				node.runContext = context.Name
			end
		end
	else
		local props = propsFor(inst)
		if #props > 0 then
			local defaults = defaultsFor(inst, props)
			local out = {}
			for _, name in props do
				local ok, value = pcall(function()
					return (inst :: any)[name]
				end)
				if ok and (not defaults or defaults[name] ~= value) then
					out[name] = encodeFor(inst, name, value)
				end
			end
			if next(out) then
				node.properties = out
			end
		end
	end
	local attributes = {}
	for name, value in inst:GetAttributes() do
		if name ~= LINK_ATTRIBUTE and isText(name) then
			attributes[name] = encodeFor(inst, name, value)
		end
	end
	if next(attributes) then
		node.attributes = attributes
	end
	local tags = {}
	for _, tag in CollectionService:GetTags(inst) do
		if isText(tag) then
			table.insert(tags, tag)
		else
			noteNotText(inst, "one of its tags is not valid text (UTF-8)")
		end
	end
	if #tags > 0 then
		node.tags = tags
	end
	return node
end

-- A cheap size estimate (bytes of JSON) so chunks stay well under Forge's body limit without encoding
-- every node twice.
local function nodeBytes(node: any): number
	local n = 160 + #pathKey(node.path)
	if node.source then
		n += math.ceil(#node.source * 1.15)
	end
	for _, values in { node.properties or {}, node.attributes or {} } do
		for _, v in values do
			local text = if type(v) == "table" then v.BinaryString else v
			n += 120 + (if type(text) == "string" then #text else 0)
		end
	end
	return n
end

-- v17: what Forge Direct Sync just wrote, per instance, so the change events of a push are not sent
-- back to Forge as Studio edits. Per instance (not "while a batch applies"): edits the user or a Team
-- Create collaborator makes to anything else during a batch still stream, and with deferred signals
-- (events delivered after the batch) the push's own events are still recognised.
local PUSH_ECHO_SECONDS = 3
type PushWrite = { at: number, source: string?, runContext: string?, deleted: boolean? }
local pushWrites: { [Instance]: PushWrite } = setmetatable({}, { __mode = "k" }) :: any

local function notePushWrite(inst: Instance, source: string?, runContext: string?, deleted: boolean?)
	pushWrites[inst] = { at = os.clock(), source = source, runContext = runContext, deleted = deleted }
end

local function isPushEcho(inst: Instance, flag: string?): boolean
	local w = pushWrites[inst]
	if not w then
		return false
	end
	if os.clock() - w.at > PUSH_ECHO_SECONDS then
		pushWrites[inst] = nil
		return false
	end
	-- Removed by a push but back under a root (Ctrl+Z of the push): a real change, so it is re-tracked.
	if w.deleted and syncPath(inst) then
		pushWrites[inst] = nil
		return false
	end
	if flag == "source" and w.source ~= nil then
		-- The script still holds exactly what the push wrote (editor text included, and the RunContext it
		-- set): its own event. Anything else is an edit made since.
		local ok, src = scriptSource(inst)
		if not ok or src ~= w.source then
			return false
		end
		if w.runContext then
			local okRc, rc = pcall(function()
				return (inst :: any).RunContext.Name
			end)
			if okRc and rc ~= w.runContext then
				return false
			end
		end
	end
	return true
end

local function touch(inst: Instance, flag: string?)
	if not sync.session or isPushEcho(inst, flag) then
		return
	end
	local flags = sync.touched[inst]
	if not flags then
		flags = {}
		sync.touched[inst] = flags
	end
	if flag then
		flags[flag] = true
	end
	local now = os.clock()
	if not sync.dirty then
		sync.dirty = true
		sync.firstTouch = now
	end
	sync.lastTouch = now
end

local function register(inst: Instance, path: { string })
	sync.known[inst] = { id = idFor(inst), path = path, key = pathKey(path) }
	if sync.conns[inst] then
		return
	end
	local list = {}
	if inst:IsA("LuaSourceContainer") then
		table.insert(list, inst.Changed:Connect(function(prop)
			if prop == "Source" or prop == "RunContext" then
				touch(inst, "source")
			elseif prop == "Name" then
				touch(inst, nil)
			end
		end))
	elseif inst:IsA("ValueBase") then
		-- ValueBase.Changed only fires for Value (with the new value).
		table.insert(list, inst.Changed:Connect(function()
			touch(inst, "props")
		end))
		table.insert(list, inst:GetPropertyChangedSignal("Name"):Connect(function()
			touch(inst, nil)
		end))
	else
		local watched = {}
		for _, name in propsFor(inst) do
			watched[name] = true
		end
		local refWatched = {}
		for _, name in refPropsFor(inst) do
			refWatched[name] = true
		end
		table.insert(list, inst.Changed:Connect(function(prop)
			if prop == "Name" then
				touch(inst, nil)
			elseif watched[prop] then
				touch(inst, "props")
			elseif refWatched[prop] then
				touch(inst, "refs")
			end
		end))
	end
	table.insert(list, inst.AttributeChanged:Connect(function()
		touch(inst, "props")
	end))
	sync.conns[inst] = list
end

local function unregister(inst: Instance)
	sync.known[inst] = nil
	if sync.refs[inst] then
		sync.refs[inst] = nil
		sync.refsDirty = true
	end
	local list = sync.conns[inst]
	if list then
		for _, c in list do
			c:Disconnect()
		end
		sync.conns[inst] = nil
	end
end

local function stopSync()
	sync.generation += 1
	sync.session = nil
	table.clear(pushWrites)
	for _, c in sync.rootConns do
		c:Disconnect()
	end
	sync.rootConns = {}
	for inst in sync.conns do
		unregister(inst)
	end
	sync.known = {}
	sync.conns = {}
	sync.touched = {}
	sync.refs = {}
	sync.refsDirty = false
	sync.dirty = false
	sync.outline = {}
	sync.outlineDirty = false
	sync.outlineSent = nil
	sync.missing = {}
end

local function resolve(path: { string }): Instance?
	local node: Instance? = game
	for _, name in path do
		node = node and node:FindFirstChild(name)
	end
	return node
end

-- The first instance in a snapshot or change body that JSONEncode refuses, for the error text.
local function unencodable(body: any): string
	local function bad(node: any): boolean
		return node ~= nil and not pcall(HttpService.JSONEncode, HttpService, node)
	end
	for _, item in body.nodes or body.changes or {} do
		if bad(item) then
			local node = item.node or item
			for _, d in item.descendants or {} do
				if bad(d) then
					node = d
					break
				end
			end
			return " at " .. string.sub((string.gsub(table.concat(node.path or {}, "."), "[^\32-\126]", "?")), 1, 300)
		end
	end
	return ""
end

local function syncPost(route: string, body: any): (boolean, string?)
	-- Encoded here, not in request(): a value JSON cannot hold is not "Forge is unreachable".
	local encoded, json = pcall(HttpService.JSONEncode, HttpService, body)
	if not encoded then
		return false, "could not encode the " .. route .. unencodable(body) .. " (" .. tostring(json) .. ")"
	end
	local ok, answer = request("POST", "/sync/" .. route, json)
	if not ok then
		if type(answer) ~= "number" then
			sync.waitingForForge = true
		end
		return false, "Forge did not take the " .. route .. " (" .. tostring(answer) .. ")"
	end
	if type(answer) ~= "table" or answer.ok ~= true then
		local err = if type(answer) == "table" then tostring(answer.error) else "no answer"
		if type(answer) == "table" and answer.resend then
			sync.wanted = true
		end
		return false, err
	end
	return true, nil
end

local function sendSnapshot(gen: number)
	local chunk, bytes, seq, count = {}, 0, 0, 0
	local place = syncPlace()
	local function send(final: boolean)
		local body: any = { mode = syncMode(), session = sync.session, place = place, seq = seq, final = final, nodes = chunk }
		if final then
			body.refs, body.refsTotal = refList()
			sync.refsDirty = false
		end
		local ok, err = syncPost("snapshot", body)
		if not ok then
			error("snapshot: " .. tostring(err), 0)
		end
		seq += 1
		chunk, bytes = {}, 0
	end
	local function visit(inst: Instance)
		if gen ~= sync.generation then
			error("snapshot restarted", 0)
		end
		if sync.known[inst] then
			return -- nested roots: already walked
		end
		local path = syncPath(inst)
		if not path then
			return
		end
		register(inst, path)
		updateRefs(inst)
		local node = buildNode(inst, path)
		local size = nodeBytes(node)
		if bytes > 0 and bytes + size > SYNC_CHUNK_BYTES then
			send(false)
		end
		table.insert(chunk, node)
		bytes += size
		count += 1
		if count > SYNC_MAX_NODES then
			error("more than " .. SYNC_MAX_NODES .. " instances under the mapped roots; sync stopped", 0)
		end
		if count % SYNC_YIELD_EVERY == 0 then
			task.wait()
		end
		for _, child in inst:GetChildren() do
			visit(child)
		end
	end
	for _, root in sync.roots do
		visit(root)
	end
	send(true)
	return count
end

-- Plugin v11: what is in this place, so Forge can tell places with the same name apart. Cached for
-- FINGERPRINT_EVERY seconds (an unlinked place asks for config every SYNC_RECHECK_OFF seconds).
local FINGERPRINT_EVERY = 30
local FINGERPRINT_NAMES = 6
local FINGERPRINT_MAX_SCRIPTS = 100000
local FINGERPRINT_SERVICES = { "Workspace", "ServerScriptService", "ReplicatedStorage", "ReplicatedFirst", "ServerStorage", "StarterPlayer", "StarterGui", "StarterPack" }
local fingerprintCache: { at: number, json: string }? = nil

local function fingerprint(): string
	local now = os.clock()
	if fingerprintCache and now - fingerprintCache.at < FINGERPRINT_EVERY then
		return fingerprintCache.json
	end
	local names, count, scripts = {}, 0, 0
	pcall(function()
		local ws = game:FindFirstChild("Workspace")
		for _, child in (if ws then ws:GetChildren() else {}) do
			if not child:IsA("Camera") and not child:IsA("Terrain") then
				count += 1
				table.insert(names, child.Name)
			end
		end
	end)
	table.sort(names)
	while #names > FINGERPRINT_NAMES do
		table.remove(names)
	end
	for _, name in FINGERPRINT_SERVICES do
		if scripts >= FINGERPRINT_MAX_SCRIPTS then
			break
		end
		pcall(function()
			local service = game:FindFirstChild(name)
			for _, inst in (if service then service:GetDescendants() else {}) do
				if inst:IsA("LuaSourceContainer") then
					scripts += 1
				end
			end
		end)
	end
	local json = HttpService:JSONEncode({ workspace = names, workspaceCount = count, scripts = math.min(scripts, FINGERPRINT_MAX_SCRIPTS) })
	fingerprintCache = { at = now, json = json }
	return json
end

-- Plugin v11 "Identify": a banner over this window's viewport for a few seconds (CoreGui is never
-- saved with the place) and one Output line. Nothing in the place is touched.
local IDENTIFY_SECONDS = 6
local function showIdentify(label: string)
	label = string.sub(label, 1, 80)
	warn("[Forge] This window is " .. label .. " (RBX Forge > Source Control > Studio sync)")
	task.spawn(function()
		local ok, gui = pcall(function()
			local old = CoreGui:FindFirstChild("ForgeBridgeIdentify")
			if old then
				old:Destroy()
			end
			local g = Instance.new("ScreenGui")
			g.Name = "ForgeBridgeIdentify"
			g.DisplayOrder = 100001
			local text = Instance.new("TextLabel")
			text.AnchorPoint = Vector2.new(0.5, 0)
			text.Position = UDim2.new(0.5, 0, 0, 24)
			text.Size = UDim2.fromOffset(520, 56)
			text.BackgroundColor3 = Color3.fromRGB(255, 122, 26)
			text.BorderSizePixel = 0
			text.TextColor3 = Color3.new(1, 1, 1)
			text.Font = Enum.Font.GothamBold
			text.TextSize = 24
			text.TextScaled = false
			text.Text = "RBX Forge: this window is " .. label
			text.Parent = g
			local corner = Instance.new("UICorner")
			corner.CornerRadius = UDim.new(0, 10)
			corner.Parent = text
			g.Parent = CoreGui
			return g
		end)
		if ok and gui then
			task.wait(IDENTIFY_SECONDS)
			pcall(function()
				gui:Destroy()
			end)
		end
	end)
end

-- "off": Forge has no sync for this place; "waiting": Forge unreachable; "ok": streaming.
local function startSync(): string
	stopSync()
	local gen = sync.generation
	local query = "/sync/config?placeId="
		.. tostring(game.PlaceId)
		.. "&gameId="
		.. tostring(game.GameId)
		.. "&place="
		.. HttpService:UrlEncode(game.Name)
		.. "&probe="
		.. SYNC_PROBE
		.. "&mode="
		.. syncMode()
	local okFp, fp = pcall(fingerprint)
	if okFp and type(fp) == "string" then
		query ..= "&fp=" .. HttpService:UrlEncode(fp)
	end
	local link = nil
	if game.PlaceId == 0 then
		pcall(function()
			link = ServerStorage:GetAttribute(LINK_ATTRIBUTE)
		end)
	end
	if type(link) == "string" and link ~= "" then
		query ..= "&link=" .. HttpService:UrlEncode(link)
	end
	local ok, config = request("GET", query)
	if not ok then
		if type(config) == "number" then
			-- An older RBX Forge without Forge Sync answers 404.
			sync.retryAt = os.clock() + SYNC_RECHECK_OLD
			sync.wanted = true
			return "off"
		end
		sync.waitingForForge = true
		return "waiting"
	end
	if type(config) == "table" and not config.enabled and type(config.stampLink) == "string" and game.PlaceId == 0 then
		-- The user linked this unpublished place to the open Forge project: keep the link in the place.
		local stamped = pcall(function()
			ServerStorage:SetAttribute(LINK_ATTRIBUTE, config.stampLink)
		end)
		if stamped then
			print("[Forge Bridge] Forge Sync: this place is now linked to the Forge project (save the place to keep the link)")
			sync.retryAt = 0
			sync.wanted = true
			return "off"
		end
	end
	if type(config) == "table" and not config.enabled and type(config.identify) == "string" and config.identify ~= "" then
		showIdentify(config.identify)
	end
	if type(config) ~= "table" or not config.enabled then
		-- Why Forge does not sync this window, once per change (e.g. another window of the place syncs it).
		local reason = if type(config) == "table" and type(config.reason) == "string" then config.reason else nil
		if reason ~= sync.offReason then
			sync.offReason = reason
			if reason and reason ~= "" then
				print("[Forge Bridge] Forge Sync is off for this window: " .. string.sub(reason, 1, 300))
			end
		end
		sync.retryAt = os.clock() + SYNC_RECHECK_OFF
		sync.wanted = true
		return "off"
	end
	sync.offReason = nil
	sync.session = tostring(config.sessionToken or "")
	sync.roots = {}
	sync.skip = {}
	for _, path in config.skip or {} do
		table.insert(sync.skip, pathKey(path))
	end
	sync.missing = {}
	sync.rootCheckAt = os.clock() + SYNC_ROOT_RECHECK
	for _, path in config.roots or {} do
		local root = resolve(path)
		if root then
			table.insert(sync.roots, root)
		else
			table.insert(sync.missing, path)
		end
	end
	sync.outline = {}
	sync.outlineMax = math.clamp(tonumber(config.outlineMax) or 0, 0, 5000)
	if sync.outlineMax > 0 then
		for _, path in config.outline or {} do
			local container = resolve(path)
			if container and not table.find(sync.outline, container) then
				table.insert(sync.outline, container)
				local function mark()
					local now = os.clock()
					if not sync.outlineDirty then
						sync.outlineDirty = true
						sync.outlineFirst = now
					end
					sync.outlineLast = now
				end
				table.insert(sync.rootConns, container.DescendantAdded:Connect(mark))
				table.insert(sync.rootConns, container.DescendantRemoving:Connect(mark))
			end
		end
		-- First outline right after the snapshot.
		sync.outlineDirty = #sync.outline > 0
		sync.outlineFirst = 0
		sync.outlineLast = 0
	end
	-- Watch before walking: anything that changes during the walk is diffed against the walk afterwards.
	for _, root in sync.roots do
		table.insert(sync.rootConns, root.DescendantAdded:Connect(function(d)
			touch(d, nil)
		end))
		table.insert(sync.rootConns, root.DescendantRemoving:Connect(function(d)
			touch(d, nil)
		end))
		table.insert(sync.rootConns, root.AncestryChanged:Connect(function()
			sync.wanted = true -- a root itself moved: start over
		end))
	end
	local count = sendSnapshot(gen)
	sync.lastFailure = nil
	sync.pushPending = true
	sync.lastPushPoll = 0
	print(("[Forge Bridge] Forge Sync: sent %d instances from %d roots"):format(count, #sync.roots))
	if #sync.missing > 0 then
		local names = {}
		for _, path in sync.missing do
			table.insert(names, table.concat(path, "."))
		end
		print("[Forge Bridge] Forge Sync: not in Studio yet (synced once they appear, e.g. after Rojo connects): " .. table.concat(names, ", "))
	end
	return "ok"
end

-- Re-paths a renamed or moved instance and its descendants. By instance, not by path: a same-name
-- sibling (Studio's Ctrl+D copy) shares the old path and keeps its own.
local function rebase(inst: Instance, newPath: { string })
	local k = sync.known[inst]
	if k then
		k.path = newPath
		k.key = pathKey(newPath)
	end
	for _, d in inst:GetDescendants() do
		local dk = sync.known[d]
		local path = if dk then syncPath(d) else nil
		if dk and path then
			dk.path = path
			dk.key = pathKey(path)
		end
	end
end

-- Forgets a removed instance and what was known below it: everything under its old path that is no
-- longer in a mapped root, or that still descends from it. A same-name sibling at that path (and its
-- subtree) is still in Studio and stays known.
local function forget(inst: Instance, oldKey: string)
	local gone = {}
	for other, k in sync.known do
		if other == inst or (underKey(k.key, oldKey) and (other:IsDescendantOf(inst) or not syncPath(other))) then
			table.insert(gone, other)
		end
	end
	for _, other in gone do
		unregister(other)
	end
end

local function sendChanges(changes: { any })
	local batch, bytes = {}, 0
	local total = 0
	local place = syncPlace()
	local function send(last: boolean?)
		local body: any = { mode = syncMode(), session = sync.session, place = place, changes = batch }
		if last and sync.refsDirty then
			-- The whole current list: Forge replaces what it had for this place.
			body.refs, body.refsTotal = refList()
			sync.refsDirty = false
		end
		local ok, err = syncPost("changes", body)
		batch, bytes = {}, 0
		if not ok then
			error("changes: " .. tostring(err), 0)
		end
	end
	for _, change in changes do
		local size = 200
		if change.node then
			size += nodeBytes(change.node)
		end
		for _, d in change.descendants or {} do
			size += nodeBytes(d)
		end
		total += size
		if total > SYNC_MAX_CHANGE_BYTES then
			-- Too much at once (a big paste): a fresh snapshot is cheaper to reason about.
			sync.wanted = true
			return
		end
		if bytes > 0 and bytes + size > SYNC_CHUNK_BYTES then
			send()
		end
		table.insert(batch, change)
		bytes += size
	end
	if #batch > 0 or sync.refsDirty then
		send(true)
	end
end

local function flush()
	local items = {}
	for inst, flags in sync.touched do
		local was = sync.known[inst]
		local path = syncPath(inst)
		local depth = if path then #path elseif was then #was.path else 0
		table.insert(items, { inst = inst, flags = flags, path = path, depth = depth })
	end
	sync.touched = {}
	sync.dirty = false
	-- Parents first: a moved/added/removed subtree is one change, its descendants ride along.
	table.sort(items, function(a, b)
		return a.depth < b.depth
	end)
	local changes = {}
	local handled: { [Instance]: boolean } = {}
	for _, item in items do
		local inst, path = item.inst, item.path
		local was = sync.known[inst]
		if handled[inst] then
			continue
		end
		if path and not was then
			register(inst, path)
			updateRefs(inst)
			local node = buildNode(inst, path)
			local descendants = {}
			for _, d in inst:GetDescendants() do
				handled[d] = true
				if not sync.known[d] then
					local dp = syncPath(d)
					if dp then
						register(d, dp)
						updateRefs(d)
						table.insert(descendants, buildNode(d, dp))
					end
				end
			end
			table.insert(changes, { kind = "added", node = node, descendants = if #descendants > 0 then descendants else nil })
		elseif was and not path then
			table.insert(changes, { kind = "removed", id = was.id, path = was.path })
			forget(inst, was.key)
		elseif was and path then
			local key = pathKey(path)
			if key ~= was.key then
				local from = was.path
				local sameParent = #path == #from and pathKey(path, #path - 1) == pathKey(from, #from - 1)
				rebase(inst, path)
				if next(sync.refs) then
					sync.refsDirty = true -- reported paths under it changed
				end
				table.insert(changes, { kind = if sameParent then "renamed" else "moved", id = was.id, from = from, node = buildNode(inst, path) })
			elseif item.flags.source then
				table.insert(changes, { kind = "source", node = buildNode(inst, path) })
			elseif item.flags.props then
				table.insert(changes, { kind = "props", node = buildNode(inst, path) })
			end
			updateRefs(inst)
		end
	end
	if #changes > 0 or sync.refsDirty then
		sendChanges(changes)
	end
end

local function outlineProps(inst: Instance): any
	local props = nil
	for _, entry in OUTLINE_PROPS do
		if inst:IsA(entry[1]) then
			local ok, value = pcall(function()
				return (inst :: any)[entry[2]]
			end)
			if ok and type(value) == "string" and value ~= "" and #value <= 1024 and isText(value) then
				props = props or {}
				props[entry[2]] = value
			end
		end
	end
	return props
end

local function insideSyncRoot(inst: Instance): boolean
	for _, r in sync.roots do
		if inst == r or inst:IsDescendantOf(r) then
			return true
		end
	end
	return false
end

-- Breadth-first over the outline containers, outside the synced roots (they stream on their own) and
-- the skip list, up to OUTLINE_DEPTH levels and outlineMax nodes. Sent only when it changed.
local function sendOutline(gen: number)
	sync.outlineDirty = false
	sync.outlineScan = os.clock()
	local nodes, truncated = {}, false
	local queue, head = {}, 1
	for _, container in sync.outline do
		if container.Parent then
			table.insert(queue, { container, pathOf(container), 0 })
		end
	end
	local seen, deep = 0, false
	while head <= #queue and not truncated do
		local item = queue[head]
		head += 1
		local inst, path, depth = item[1], item[2], item[3]
		if depth >= OUTLINE_DEPTH then
			if #inst:GetChildren() > 0 then
				deep = true
			end
			continue
		end
		for _, child in inst:GetChildren() do
			if OUTLINE_SKIP_CLASSES[child.ClassName] or SYNC_SKIP_NAMES[child.Name] or child.Name == "" or not isText(child.Name) or insideSyncRoot(child) then
				continue
			end
			local childPath = table.clone(path)
			table.insert(childPath, child.Name)
			local key = pathKey(childPath)
			local skipped = false
			for _, sk in sync.skip do
				if underKey(key, sk) then
					skipped = true
					break
				end
			end
			if skipped then
				continue
			end
			if #nodes >= sync.outlineMax then
				truncated = true
				break
			end
			table.insert(nodes, { path = childPath, className = child.ClassName, props = outlineProps(child) })
			table.insert(queue, { child, childPath, depth + 1 })
			seen += 1
			if seen % SYNC_YIELD_EVERY == 0 then
				task.wait()
				if gen ~= sync.generation then
					return
				end
			end
		end
	end
	truncated = truncated or deep
	local signature = HttpService:JSONEncode({ nodes, truncated })
	if signature == sync.outlineSent then
		return
	end
	local ok, err = syncPost("outline", { session = sync.session, place = syncPlace(), nodes = nodes, truncated = truncated })
	if not ok then
		error("outline: " .. tostring(err), 0)
	end
	sync.outlineSent = signature
end

-- Typing in the Script Editor of an unpublished place: the document changed, Source may not have yet.
if scriptEditor then
	pcall(function()
		scriptEditor.TextDocumentDidChange:Connect(function(doc)
			if game.PlaceId ~= 0 or not sync.session then
				return
			end
			local ok, inst = pcall(function()
				return doc:GetScript()
			end)
			if ok and inst and sync.known[inst] then
				touch(inst, "source")
			end
		end)
	end)
end

-- ------------------------------------------------------------ Direct 2-Way Push (v15)

local collectionService = nil :: any
pcall(function()
	collectionService = game:GetService("CollectionService")
end)

local function fromBase64(text: string): string?
	local out, acc, bits = {}, 0, 0
	for c in string.gmatch(text, "[%w%+/]") do
		acc = bit32.band(acc * 64 + (string.find(B64_ALPHABET, c, 1, true) :: number) - 1, 0xFFFF)
		bits += 6
		if bits >= 8 then
			bits -= 8
			table.insert(out, string.char(bit32.band(bit32.rshift(acc, bits), 255)))
		end
	end
	return table.concat(out)
end

local function decodeRojoValue(v: any): any
	local t = type(v)
	if t == "string" or t == "boolean" or t == "number" then
		return v
	end
	if t ~= "table" then
		return nil
	end
	if type(v.BinaryString) == "string" then
		return fromBase64(v.BinaryString)
	elseif v.Vector3 then
		return Vector3.new(v.Vector3[1], v.Vector3[2], v.Vector3[3])
	elseif v.Vector2 then
		return Vector2.new(v.Vector2[1], v.Vector2[2])
	elseif v.Color3 then
		return Color3.new(v.Color3[1], v.Color3[2], v.Color3[3])
	elseif v.BrickColor ~= nil then
		return BrickColor.new(v.BrickColor)
	elseif v.NumberRange then
		return NumberRange.new(v.NumberRange[1], v.NumberRange[2])
	elseif v.UDim then
		return UDim.new(v.UDim[1], v.UDim[2])
	elseif v.UDim2 then
		return UDim2.new(v.UDim2[1][1], v.UDim2[1][2], v.UDim2[2][1], v.UDim2[2][2])
	elseif v.CFrame then
		local p = v.CFrame.position
		local o = v.CFrame.orientation
		return CFrame.new(p[1], p[2], p[3], o[1][1], o[1][2], o[1][3], o[2][1], o[2][2], o[2][3], o[3][1], o[3][2], o[3][3])
	elseif v.ColorSequence and type(v.ColorSequence.keypoints) == "table" then
		local pts = {}
		for _, kp in v.ColorSequence.keypoints do
			table.insert(pts, ColorSequenceKeypoint.new(kp.time, Color3.new(kp.color[1], kp.color[2], kp.color[3])))
		end
		return ColorSequence.new(pts)
	elseif v.NumberSequence and type(v.NumberSequence.keypoints) == "table" then
		local pts = {}
		for _, kp in v.NumberSequence.keypoints do
			table.insert(pts, NumberSequenceKeypoint.new(kp.time, kp.value, kp.envelope or 0))
		end
		return NumberSequence.new(pts)
	elseif v.Enum ~= nil then
		return v.Enum
	end
	return nil
end

local function findServiceOrChild(name: string): Instance?
	local existing = game:FindFirstChild(name)
	if existing then
		return existing
	end
	local ok, svc = pcall(function()
		return game:GetService(name)
	end)
	return if ok then svc else nil
end

local function ensureParentOf(path: { string }): Instance?
	if #path < 2 then
		return nil
	end
	local node = findServiceOrChild(path[1])
	if not node then
		return nil
	end
	for i = 2, #path - 1 do
		local name = path[i]
		local child = node:FindFirstChild(name)
		if not child then
			child = Instance.new("Folder")
			child.Name = name
			notePushWrite(child)
			child.Parent = node
			local sp = syncPath(child)
			if sp then
				register(child, sp)
			end
		end
		node = child
	end
	return node
end

-- v17: inside a Wally package folder (Packages / ServerPackages / DevPackages / _Index), which Direct
-- Sync pushes from disk outside the synced roots. Never the package folder itself.
local PACKAGE_FOLDER_NAMES = { Packages = true, ServerPackages = true, DevPackages = true, _Index = true }
local function insidePackageFolder(inst: Instance): boolean
	local node = inst.Parent
	while node and node ~= game do
		if PACKAGE_FOLDER_NAMES[node.Name] then
			return true
		end
		node = node.Parent
	end
	return false
end

local function applySinglePushOp(op: any): (boolean, string?, string?)
	local kind = op.kind
	local path = op.path
	if type(path) ~= "table" or #path < 2 then
		return false, "skipped", "invalid path"
	end
	if kind == "delete" then
		local target = resolve(path)
		if not target then
			return true, nil, nil
		end
		if not insideSyncRoot(target) and not insidePackageFolder(target) then
			return false, "skipped", "outside synced root"
		end
		notePushWrite(target, nil, nil, true)
		unregister(target)
		for _, d in target:GetDescendants() do
			notePushWrite(d, nil, nil, true)
			unregister(d)
		end
		target.Parent = nil
		return true, nil, nil
	end

	local parent = ensureParentOf(path)
	if not parent then
		return false, "error", "parent service not found"
	end
	local name = path[#path]
	local existing = parent:FindFirstChild(name)

	if kind == "upsert-folder" then
		if not existing then
			local folder = Instance.new("Folder")
			folder.Name = name
			notePushWrite(folder)
			folder.Parent = parent
			local sp = syncPath(folder)
			if sp then
				register(folder, sp)
			end
		end
		return true, nil, nil
	end

	local targetClass = if type(op.className) == "string" and op.className ~= "" then op.className else "Folder"
	local inst = existing
	if existing and existing.ClassName ~= targetClass then
		local replacement = Instance.new(targetClass)
		replacement.Name = name
		notePushWrite(replacement)
		notePushWrite(existing, nil, nil, true)
		for _, d in existing:GetDescendants() do
			notePushWrite(d)
		end
		for _, child in existing:GetChildren() do
			child.Parent = replacement
		end
		unregister(existing)
		existing.Parent = nil
		inst = replacement
	end

	if not inst then
		inst = Instance.new(targetClass)
		inst.Name = name
	end

	if kind == "upsert-script" then
		local src = tostring(op.source or "")
		local wantRc = if type(op.runContext) == "string" and op.runContext ~= "" then op.runContext else nil
		notePushWrite(inst, src, wantRc)
		local same = false
		if inst.Parent then
			-- Both the property and (unpublished places) the open editor's text must already match.
			local okSame, current = pcall(function()
				return (inst :: any).Source
			end)
			local okDoc, doc = scriptSource(inst)
			same = okSame and current == src and okDoc and doc == src
		end
		-- Unchanged (Packages pushed again, a re-snapshot): no write, no Team Create replication.
		local updated = same
		if not updated and inst.Parent and scriptEditor and (scriptEditor :: any).UpdateSourceAsync then
			local okEdit = pcall(function()
				(scriptEditor :: any):UpdateSourceAsync(inst, function()
					return src
				end)
			end)
			if okEdit then
				updated = true
			end
		end
		if not updated then
			(inst :: any).Source = src
		end
		if type(op.runContext) == "string" and op.runContext ~= "" then
			pcall(function()
				local want = (Enum.RunContext :: any)[op.runContext]
				if (inst :: any).RunContext ~= want then
					(inst :: any).RunContext = want
				end
			end)
		end
	elseif kind == "upsert-instance" then
		notePushWrite(inst)
		if type(op.properties) == "table" then
			for propName, rawVal in op.properties do
				local val = decodeRojoValue(rawVal)
				if val ~= nil then
					pcall(function()
						(inst :: any)[propName] = val
					end)
				end
			end
		end
		if type(op.attributes) == "table" then
			for attrName, rawVal in op.attributes do
				local val = decodeRojoValue(rawVal)
				pcall(function()
					inst:SetAttribute(attrName, val)
				end)
			end
		end
		if collectionService and type(op.tags) == "table" then
			pcall(function()
				for _, oldTag in collectionService:GetTags(inst) do
					collectionService:RemoveTag(inst, oldTag)
				end
				for _, tag in op.tags do
					collectionService:AddTag(inst, tostring(tag))
				end
			end)
		end
	else
		return false, "skipped", "unknown push op"
	end

	if not inst.Parent then
		inst.Parent = parent
	end
	local sp = syncPath(inst)
	if sp then
		register(inst, sp)
		updateRefs(inst)
	end
	return true, nil, nil
end

-- Returns whether Forge took the ack.
local function applyPushBatch(batch: any): boolean
	if type(batch) ~= "table" or type(batch.batchId) ~= "string" or type(batch.ops) ~= "table" then
		return false
	end
	local applied: { string } = {}
	local skipped = {}
	local errors = {}

	local recording = nil
	if ChangeHistoryService then
		local okRec, id = pcall(function()
			return ChangeHistoryService:TryBeginRecording("Forge Direct Sync", "Apply disk changes from RBX Forge")
		end)
		if okRec then
			recording = id
		end
	end

	sync.applyingPush = true
	local okRun, runErr = pcall(function()
		for _, op in batch.ops do
			local okOp, okSuccess, failKind, reason = pcall(applySinglePushOp, op)
			if not okOp then
				table.insert(errors, { path = if type(op.path) == "table" then op.path else { "unknown" }, message = string.sub(tostring(okSuccess), 1, 900) })
			elseif okSuccess then
				if type(op.file) == "string" and op.file ~= "" then
					table.insert(applied, op.file)
				end
			elseif failKind == "skipped" then
				table.insert(skipped, { path = op.path, reason = string.sub(tostring(reason or "skipped"), 1, 400) })
			else
				table.insert(errors, { path = op.path, message = string.sub(tostring(reason or "error"), 1, 900) })
			end
		end
	end)

	local shouldCommit = okRun and (#applied > 0 or #errors == 0)
	if recording and ChangeHistoryService then
		pcall(function()
			ChangeHistoryService:FinishRecording(
				recording,
				if shouldCommit then Enum.FinishRecordingOperation.Commit else Enum.FinishRecordingOperation.Cancel
			)
		end)
	end
	sync.applyingPush = false

	if not shouldCommit then
		applied = {}
	end
	if not okRun then
		table.insert(errors, { path = { "batch" }, message = string.sub(tostring(runErr), 1, 900) })
	end

	if #applied > 0 then
		print(("[Forge Bridge] Forge Direct Sync: applied %d change(s) from disk"):format(#applied))
	end
	if #errors > 0 then
		warn(("[Forge Bridge] Forge Direct Sync: %d error(s) applying disk changes: %s"):format(#errors, tostring(errors[1].message)))
	end

	if sync.session then
		local ackBody: any = {
			session = sync.session,
			batchId = batch.batchId,
			applied = applied,
		}
		if #skipped > 0 then
			ackBody.skipped = skipped
		end
		if #errors > 0 then
			ackBody.errors = errors
		end
		local okPost, took = pcall(syncPost, "push-ack", ackBody)
		return okPost and took == true
	end
	return false
end

local function drainPushQueue()
	if not sync.session or not isEditMode() then
		return
	end
	sync.pushPending = false
	sync.lastPushPoll = os.clock()
	for _ = 1, 32 do
		if not sync.session or not isEditMode() then
			return
		end
		local ok, answer = request("GET", "/sync/push?session=" .. HttpService:UrlEncode(sync.session))
		if not ok or type(answer) ~= "table" or type(answer.batch) ~= "table" then
			return
		end
		if not applyPushBatch(answer.batch) then
			-- The ack did not land: Forge would hand the same batch back at once. Wait for the next turn.
			return
		end
	end
end

local function syncLoop()
	while alive do
		if not enabled then
			if sync.session then
				stopSync()
				sync.wanted = true
			end
			task.wait(1)
			continue
		end
		-- v13: never sync while this DataModel simulates (Run mode); a fresh snapshot once it stops.
		if not isEditMode() then
			if not sync.paused then
				sync.paused = true
				print("[Forge Bridge] Forge Sync paused: this DataModel is running (playtest); it checks again when the test stops")
			end
			if sync.session then
				stopSync()
			end
			sync.wanted = true
			sync.retryAt = 0
			task.wait(0.5)
			continue
		elseif sync.paused then
			sync.paused = false
			sync.wanted = true
			sync.retryAt = 0
		end
		local now = os.clock()
		if sync.session and #sync.missing > 0 and now >= sync.rootCheckAt then
			sync.rootCheckAt = now + SYNC_ROOT_RECHECK
			for _, path in sync.missing do
				if resolve(path) then
					print("[Forge Bridge] Forge Sync: " .. table.concat(path, ".") .. " is in Studio now; sending a fresh snapshot")
					sync.wanted = true
					sync.retryAt = 0
					break
				end
			end
		end
		if sync.wanted and not sync.waitingForForge and now >= sync.retryAt then
			sync.wanted = false
			sync.starting = true
			local ok, result = pcall(startSync)
			sync.starting = false
			if not ok then
				if tostring(result) ~= sync.lastFailure then
					sync.lastFailure = tostring(result)
					warn("[Forge Bridge] Forge Sync: " .. tostring(result))
				end
				stopSync()
				if not sync.waitingForForge then
					sync.wanted = true
					sync.retryAt = os.clock() + RETRY_SECONDS * 2
				end
			end
		elseif sync.session and sync.dirty and (now - sync.lastTouch >= SYNC_DEBOUNCE or now - sync.firstTouch >= SYNC_MAX_WAIT) then
			local ok, err = pcall(flush)
			if not ok then
				warn("[Forge Bridge] Forge Sync: " .. tostring(err) .. "; sending a fresh snapshot")
				stopSync()
				if not sync.waitingForForge then
					sync.wanted = true
					sync.retryAt = os.clock() + RETRY_SECONDS
				end
			end
		end
		now = os.clock()
		-- The outline waits for a pending change flush, but not for longer than OUTLINE_MAX_WAIT: a steady
		-- stream of edits under the roots (typing, a plugin nudging values) used to hold it back for good,
		-- so instances deleted outside the roots stayed in the Game tab.
		if
			sync.session
			and #sync.outline > 0
			and (not sync.dirty or now - sync.outlineFirst >= OUTLINE_MAX_WAIT or now - sync.outlineScan >= OUTLINE_RESCAN)
			and (
				(sync.outlineDirty and (now - sync.outlineLast >= OUTLINE_DEBOUNCE or now - sync.outlineFirst >= OUTLINE_MAX_WAIT))
				or now - sync.outlineScan >= OUTLINE_RESCAN
			)
		then
			-- The outline is only for display: a failure waits for the next rescan, sync keeps going.
			local ok, err = pcall(sendOutline, sync.generation)
			if not ok then
				warn("[Forge Bridge] Forge Sync outline: " .. tostring(err))
				sync.outlineDirty = false
				sync.outlineScan = os.clock()
			end
		end
		if sync.session and (sync.pushPending or now - sync.lastPushPoll >= 2) then
			local okPush, errPush = pcall(drainPushQueue)
			if not okPush then
				warn("[Forge Bridge] Forge Direct Sync error: " .. tostring(errPush))
			end
		end
		if sync.wanted and not sync.session then
			task.wait(0.5)
		else
			task.wait(0.1)
		end
	end
	stopSync()
end

-- ------------------------------------------------------------ Delete in Studio (version 7)
--
-- The only change the plugin makes to the place: the Game tab's "Delete in Studio", confirmed by the
-- user in Forge, for an instance that exists only in Studio. Refused for services, default containers,
-- same-name siblings (the path would be ambiguous), and anything Forge Sync streams to files: a mapped
-- root, something inside one, or something that holds one (those are files; delete the file instead).
-- The instance is parented to nil inside a ChangeHistoryService recording (Creator Hub:
-- TryBeginRecording / FinishRecording), the way Studio's own Delete works, so Ctrl+Z restores it.

local function isPrefix(prefix: { string }, path: { string }): boolean
	if #prefix > #path then
		return false
	end
	for i, name in prefix do
		if path[i] ~= name then
			return false
		end
	end
	return true
end

-- The instance at `path` and nil, or nil and why it cannot be deleted.
local function deleteTarget(path: any, className: any): (Instance?, string?)
	if type(path) ~= "table" or #path < 1 then
		return nil, "no instance path"
	end
	local dotted = table.concat(path, ".")
	if #path < 2 then
		return nil, dotted .. " is a service; services cannot be deleted"
	end
	if not sync.session then
		return nil, "Forge Sync is not running in this Studio, so the plugin cannot tell what is synced; reconnect and try again"
	end
	local node: Instance = game
	for i, name in path do
		if type(name) ~= "string" or name == "" then
			return nil, "bad instance path"
		end
		local found, count = nil, 0
		for _, child in node:GetChildren() do
			if child.Name == name then
				found = found or child
				count += 1
			end
		end
		local here = table.concat(path, ".", 1, i)
		if count == 0 then
			return nil, here .. " is not in Studio (already deleted?)"
		elseif count > 1 then
			return nil, "Studio has " .. count .. " instances named " .. here .. "; delete the right one in Studio's Explorer"
		end
		node = found
	end
	if node.Parent == game then
		return nil, dotted .. " is a service; services cannot be deleted"
	end
	if type(className) == "string" and className ~= "" and node.ClassName ~= className then
		return nil, dotted .. " is a " .. node.ClassName .. " in Studio now, not a " .. className .. "; refresh and try again"
	end
	for _, r in sync.roots do
		if node == r or node:IsDescendantOf(r) then
			return nil, dotted .. " is synced to a file (a Rojo $path); delete the file in Forge instead"
		end
		if r:IsDescendantOf(node) then
			return nil, dotted .. " holds " .. table.concat(pathOf(r), ".") .. ", which is synced to files; delete those files in Forge instead"
		end
	end
	for _, p in sync.missing do
		if isPrefix(path, p) or isPrefix(p, path) then
			return nil, dotted .. " is where Rojo builds " .. table.concat(p, ".") .. "; it is not Studio-only"
		end
	end
	if node.Parent and node.Parent.Parent == game and node.Name == node.ClassName then
		return nil, dotted .. " is a default " .. node.ClassName .. " container; Studio needs it"
	end
	local key = pathKey(path)
	for _, sk in sync.skip do
		if underKey(key, sk) or underKey(sk, key) then
			return nil, dotted .. " is (or holds) a Wally packages folder; change the packages instead"
		end
	end
	return node, nil
end

-- Removes the instance (undoable); returns true or false and why.
local function deleteInStudio(path: any, className: any): (boolean, string?)
	local node, why = deleteTarget(path, className)
	if not node then
		return false, why
	end
	local recording = nil
	if ChangeHistoryService then
		local ok, id = pcall(function()
			return ChangeHistoryService:TryBeginRecording("Forge: delete " .. node.Name, "Delete " .. table.concat(path, ".") .. " (from RBX Forge)")
		end)
		recording = if ok then id else nil
	end
	if not recording then
		-- Without a recording Ctrl+Z could not bring it back: refuse rather than delete for good.
		return false, "Studio is recording another change (or refused to record this one); try again in a moment"
	end
	local ok, err = pcall(function()
		node.Parent = nil
	end)
	pcall(function()
		ChangeHistoryService:FinishRecording(recording, if ok then Enum.FinishRecordingOperation.Commit else Enum.FinishRecordingOperation.Cancel)
	end)
	if not ok then
		return false, "Studio refused: " .. tostring(err)
	end
	-- The Game tab drops it on the next loop turn instead of after the debounce.
	sync.outlineDirty = true
	sync.outlineFirst = 0
	print("[Forge Bridge] deleted " .. table.concat(path, ".") .. " (Ctrl+Z in Studio restores it)")
	return true, nil
end

local function runDeleteJob(job: any)
	local ok, err = pcall(function()
		post(job, { type = "accepted" })
		local target = if type(job.target) == "table" then job.target else {}
		local done, why = deleteInStudio(target.path, target.className)
		if done then
			post(job, { type = "done", marks = {} })
		else
			post(job, { type = "error", message = tostring(why) })
		end
	end)
	if not ok then
		warn("[Forge Bridge] " .. tostring(err))
	end
end

-- ------------------------------------------------------------ Model Lab (v10)

local function findByPath(path: any): Instance?
	if type(path) ~= "table" then
		return nil
	end
	local node: Instance? = game
	for i, name in path do
		if type(name) ~= "string" or not node then
			return nil
		end
		local child = node:FindFirstChild(name)
		if not child and i == 1 then
			-- "Workspace" / "ServerStorage"...: a service name
			local ok, service = pcall(function()
				return game:GetService(name)
			end)
			child = if ok then service else nil
		end
		node = child
	end
	return node
end

-- The floor in front of the camera, facing it (the model's front is -Z).
local function buildOrigin(): CFrame
	local camera = workspace.CurrentCamera
	local cf = if camera then camera.CFrame else CFrame.new(0, 10, 30)
	local look = Vector3.new(cf.LookVector.X, 0, cf.LookVector.Z)
	look = if look.Magnitude > 1e-3 then look.Unit else Vector3.new(0, 0, -1)
	local at = cf.Position + look * 28
	local hit = workspace:Raycast(at + Vector3.new(0, 300, 0), Vector3.new(0, -2000, 0))
	local ground = if hit then hit.Position else Vector3.new(at.X, 0, at.Z)
	return CFrame.lookAt(ground, ground - look)
end

local function runModelJob(job: any)
	local folder: Folder? = nil
	local ok, err = pcall(function()
		post(job, { type = "accepted" })
		local spec = if type(job.model) == "table" then job.model else {}
		local guard = nil
		if type(spec.guard) == "table" and #spec.guard > 0 then
			guard = findByPath(spec.guard)
			if not guard or not guard:IsA("Model") then
				error("the guard to copy, " .. table.concat(spec.guard, ".") .. ", is not a Model in this place", 0)
			end
		end
		folder = jobFolder()
		buildModules(job.modules or {}, folder :: Folder)
		local module = (folder :: Folder):FindFirstChild(job.entry or "Build")
		if not module then
			error("the job has no build script", 0)
		end
		local build = require(module :: ModuleScript) :: any
		if type(build) ~= "function" then
			error("the build script must return function(model, ctx)", 0)
		end
		local recording = nil
		if ChangeHistoryService then
			local okRec, id = pcall(function()
				return ChangeHistoryService:TryBeginRecording("Forge: build " .. tostring(job.name), "Build " .. tostring(job.name) .. " (RBX Forge Model Lab)")
			end)
			recording = if okRec then id else nil
		end
		local model = Instance.new("Model")
		model.Name = job.name
		local okBuild, buildErr = pcall(build, model, { origin = buildOrigin(), preview = false, guard = guard, areaId = spec.areaId })
		if okBuild then
			model.Parent = workspace
		else
			model:Destroy()
		end
		if recording then
			pcall(function()
				ChangeHistoryService:FinishRecording(recording, if okBuild then Enum.FinishRecordingOperation.Commit else Enum.FinishRecordingOperation.Cancel)
			end)
		end
		if not okBuild then
			error("the build script failed: " .. tostring(buildErr), 0)
		end
		pcall(function()
			game:GetService("Selection"):Set({ model })
		end)
		local parts = 0
		for _, d in model:GetDescendants() do
			if d:IsA("BasePart") then
				parts += 1
			end
		end
		print("[Forge Bridge] built " .. model:GetFullName() .. " (" .. parts .. " parts; Ctrl+Z in Studio removes it)")
		post(job, { type = "log", message = HttpService:JSONEncode({ built = model.Name, parts = parts, path = model:GetFullName() }) })
		post(job, { type = "done", marks = {} })
	end)
	if folder then
		folder:Destroy()
	end
	if not ok then
		warn("[Forge Bridge] " .. tostring(err))
		pcall(post, job, { type = "error", message = tostring(err) })
	end
end

-- ------------------------------------------------------------ Insert from the model inbox (v14)
--
-- An agent's <id>.insert.json in Forge's model inbox (the user opted in, in Forge's settings). Forge
-- has checked the file (inside its inbox, .rbxm / .rbxmx, size) and sends: job.insert = { parent =
-- {service, names...}, replace, format, file, size, blobs = { bytes = n, tree = n? } }. The plugin
-- fetches blob "bytes" (base64 chunks of the file) from /blob/<job>/bytes/<i> and reads them with
-- SerializationService:DeserializeInstancesAsync (Roblox's binary model format). For an .rbxmx that
-- Studio will not read that way it fetches blob "tree" (JSON text chunks: Forge's reading of the XML)
-- and builds it with Instance.new. Properties Studio will not take there are reported as skipped.
-- The instances go under the parent (a service, then names; missing ones are created as Folders,
-- RBX_ANIMSAVES in ServerStorage as a Model like the Animation Editor's) inside one
-- ChangeHistoryService recording: Ctrl+Z removes them, and brings back what replace removed.

local INSERT_SERVICES = {
	Workspace = true,
	ServerStorage = true,
	ReplicatedStorage = true,
	ReplicatedFirst = true,
	ServerScriptService = true,
	StarterGui = true,
	StarterPack = true,
	StarterPlayer = true,
	Lighting = true,
	SoundService = true,
	Teams = true,
	TextChatService = true,
	MaterialService = true,
}

local B64: { [number]: number } = {}
do
	local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	for i = 1, 64 do
		B64[string.byte(alphabet, i)] = i - 1
	end
end

-- Decodes one base64 chunk (no whitespace; "=" padding only at its end) into buf at offset; returns
-- the offset after the last byte written.
local function base64Into(text: string, buf: buffer, offset: number): number
	local size = buffer.len(buf)
	for i = 1, #text, 4 do
		local a, b, c, d = string.byte(text, i, i + 3)
		local va, vb = B64[a or 0], B64[b or 0]
		if va == nil or vb == nil then
			error("RBX Forge sent a damaged model (bad base64)", 0)
		end
		local vc, vd = B64[c or 61], B64[d or 61]
		if offset + 1 + (if vc then 1 else 0) + (if vc and vd then 1 else 0) > size then
			error("RBX Forge sent more bytes than the model's size", 0)
		end
		buffer.writeu8(buf, offset, bit32.band(bit32.bor(bit32.lshift(va, 2), bit32.rshift(vb, 4)), 255))
		offset += 1
		if vc then
			buffer.writeu8(buf, offset, bit32.band(bit32.bor(bit32.lshift(vb, 4), bit32.rshift(vc, 2)), 255))
			offset += 1
			if vd then
				buffer.writeu8(buf, offset, bit32.band(bit32.bor(bit32.lshift(vc, 6), vd), 255))
				offset += 1
			end
		end
	end
	return offset
end

local function fetchChunk(job: any, name: string, i: number, count: number): string
	local ok, answer = request("GET", "/blob/" .. job.id .. "/" .. name .. "/" .. i)
	if not ok or type(answer) ~= "table" or type(answer.data) ~= "string" then
		error("could not fetch the model from RBX Forge (" .. name .. " " .. (i + 1) .. "/" .. count .. ": " .. tostring(answer) .. ")", 0)
	end
	return answer.data
end

local function deserializeModel(buf: buffer): ({ Instance }?, string?)
	local okService, service = pcall(function()
		return game:GetService("SerializationService")
	end)
	if not okService or not service then
		return nil, "this Studio has no SerializationService (update Roblox Studio)"
	end
	local ok, result = pcall(function()
		return (service :: any):DeserializeInstancesAsync(buf)
	end)
	if not ok then
		return nil, tostring(result)
	end
	if type(result) ~= "table" or #result == 0 then
		return nil, "it holds no instances"
	end
	return result, nil
end

local function insertValue(p: any): any
	local v = p.v
	if p.t == "vector2" then
		return Vector2.new(v[1], v[2])
	elseif p.t == "udim" then
		return UDim.new(v[1], v[2])
	elseif p.t == "udim2" then
		return UDim2.new(v[1], v[2], v[3], v[4])
	elseif p.t == "range" then
		return NumberRange.new(math.min(v[1], v[2]), math.max(v[1], v[2]))
	elseif p.t == "nseq" then
		local keys = {}
		for _, k in v do
			table.insert(keys, NumberSequenceKeypoint.new(k[1], k[2], k[3]))
		end
		return NumberSequence.new(keys)
	elseif p.t == "cseq" then
		local keys = {}
		for _, k in v do
			table.insert(keys, ColorSequenceKeypoint.new(k[1], Color3.new(k[2], k[3], k[4])))
		end
		return ColorSequence.new(keys)
	end
	return propValue(p)
end

-- An enum property's item with value v (the property's current value says which enum), else v.
local function enumValue(inst: Instance, key: string, v: any): any
	local ok, item = pcall(function()
		local current = (inst :: any)[key]
		if typeof(current) ~= "EnumItem" then
			return nil
		end
		for _, it in current.EnumType:GetEnumItems() do
			if it.Value == v then
				return it
			end
		end
		return nil
	end)
	return if ok and item ~= nil then item else v
end

-- Builds Forge's reading of an .rbxmx (InstanceJson nodes); refs between them are set at the end.
local function buildTree(roots: any, skipped: { [string]: boolean }): { Instance }
	local refs: { [string]: Instance } = {}
	local pending = {}
	local function build(data: any, parent: Instance?): Instance
		local okNew, inst = pcall(Instance.new, data.className)
		if not okNew then
			error("Studio cannot create a " .. tostring(data.className) .. " (" .. tostring(inst) .. ")", 0)
		end
		inst.Name = tostring(data.name)
		if type(data.ref) == "string" then
			refs[data.ref] = inst
		end
		for key, p in data.props or {} do
			if p.t == "ref" then
				table.insert(pending, { inst = inst, key = key, ref = p.v })
			else
				local ok = pcall(function()
					(inst :: any)[key] = if p.t == "token" then enumValue(inst, key, p.v) else insertValue(p)
				end)
				if not ok then
					skipped[data.className .. "." .. key] = true
				end
			end
		end
		for key, value in data.attributes or {} do
			pcall(function()
				inst:SetAttribute(key, value)
			end)
		end
		for _, tag in data.tags or {} do
			pcall(function()
				CollectionService:AddTag(inst, tag)
			end)
		end
		for _, child in data.children or {} do
			build(child, inst)
		end
		if parent then
			inst.Parent = parent
		end
		return inst
	end
	local out = {}
	for _, data in roots do
		table.insert(out, build(data, nil))
	end
	for _, p in pending do
		local target = refs[p.ref]
		local ok = target ~= nil and pcall(function()
			(p.inst :: any)[p.key] = target
		end)
		if not ok then
			skipped[p.inst.ClassName .. "." .. p.key] = true
		end
	end
	return out
end

-- The parent to insert into; names missing after the service are created (listed in created).
local function insertParent(path: { string }, created: { string }): Instance
	local service = path[1]
	if not INSERT_SERVICES[service] then
		error(tostring(service) .. " is not a service models are inserted into", 0)
	end
	local okService, node = pcall(function()
		return game:GetService(service)
	end)
	if not okService or not node then
		error(service .. " is not a service in this place", 0)
	end
	for i = 2, #path do
		local name = path[i]
		local found, count = nil, 0
		for _, c in node:GetChildren() do
			if c.Name == name then
				found = found or c
				count += 1
			end
		end
		if count > 1 then
			error("Studio has " .. count .. " instances named " .. table.concat(path, ".", 1, i) .. "; rename one or pick another parent", 0)
		end
		if not found then
			found = Instance.new(if i == 2 and service == "ServerStorage" and name == "RBX_ANIMSAVES" then "Model" else "Folder")
			found.Name = name
			found.Parent = node
			table.insert(created, found:GetFullName())
		end
		node = found
	end
	return node
end

local function runInsertJob(job: any)
	local made: { Instance }? = nil
	local ok, err = pcall(function()
		post(job, { type = "accepted" })
		local spec = if type(job.insert) == "table" then job.insert else {}
		if type(spec.parent) ~= "table" or #spec.parent < 1 then
			error("the insert job has no parent", 0)
		end
		local blobs = if type(spec.blobs) == "table" then spec.blobs else {}
		local size = tonumber(spec.size) or 0
		local chunks = tonumber(blobs.bytes) or 0
		if size <= 0 or chunks <= 0 then
			error("the insert job has no file", 0)
		end
		local buf = buffer.create(size)
		local offset = 0
		for i = 0, chunks - 1 do
			offset = base64Into(fetchChunk(job, "bytes", i, chunks), buf, offset)
			task.wait()
		end
		if offset ~= size then
			error("RBX Forge sent " .. offset .. " of the model's " .. size .. " bytes", 0)
		end

		local via = "serialization"
		local skipped: { [string]: boolean } = {}
		local roots, why = deserializeModel(buf)
		buf = nil :: any
		if not roots then
			local treeChunks = tonumber(blobs.tree) or 0
			if spec.format ~= "rbxmx" or treeChunks <= 0 then
				error("Studio could not read " .. tostring(spec.file) .. ": " .. tostring(why), 0)
			end
			local parts = {}
			for i = 0, treeChunks - 1 do
				parts[i + 1] = fetchChunk(job, "tree", i, treeChunks)
			end
			local okTree, tree = pcall(function()
				return HttpService:JSONDecode(table.concat(parts))
			end)
			if not okTree or type(tree) ~= "table" or #tree == 0 then
				error("Studio could not read " .. tostring(spec.file) .. " (" .. tostring(why) .. "), and Forge's reading of it is damaged", 0)
			end
			made = buildTree(tree, skipped)
			via = "tree"
		else
			made = roots
		end
		local list = made :: { Instance }

		local recording = nil
		if ChangeHistoryService then
			local okRec, id = pcall(function()
				return ChangeHistoryService:TryBeginRecording("Forge: insert " .. tostring(spec.file), "Insert " .. tostring(spec.file) .. " (from RBX Forge's model inbox)")
			end)
			recording = if okRec then id else nil
		end
		if not recording then
			-- Without a recording Ctrl+Z could not take it out again: refuse rather than insert.
			error("Studio is recording another change (or refused to record this one); try again in a moment", 0)
		end
		local created: { string } = {}
		local replaced = 0
		local okInsert, insertErr = pcall(function()
			local parent = insertParent(spec.parent, created)
			if spec.replace == true then
				local names = {}
				for _, r in list do
					names[r.Name] = true
				end
				for _, c in parent:GetChildren() do
					if names[c.Name] then
						c.Parent = nil
						replaced += 1
					end
				end
			end
			for _, r in list do
				r.Parent = parent
			end
		end)
		pcall(function()
			ChangeHistoryService:FinishRecording(recording, if okInsert then Enum.FinishRecordingOperation.Commit else Enum.FinishRecordingOperation.Cancel)
		end)
		if not okInsert then
			error("Studio refused the insert: " .. tostring(insertErr), 0)
		end
		made = nil

		pcall(function()
			game:GetService("Selection"):Set(list)
		end)
		local paths = {}
		for i, r in list do
			if i > 200 then
				break
			end
			table.insert(paths, r:GetFullName())
		end
		local skippedList = {}
		for name in skipped do
			if #skippedList < 50 then
				table.insert(skippedList, name)
			end
		end
		table.sort(skippedList)
		print("[Forge Bridge] inserted " .. tostring(spec.file) .. " as " .. table.concat(paths, ", ") .. (if replaced > 0 then " (replaced " .. replaced .. ")" else "") .. "; Ctrl+Z in Studio undoes it")
		post(job, { type = "log", message = HttpService:JSONEncode({ inserted = paths, replaced = replaced, via = via, created = created, skipped = skippedList }) })
		post(job, { type = "done", marks = {} })
	end)
	if made then
		for _, inst in made do
			pcall(function()
				inst:Destroy()
			end)
		end
	end
	if not ok then
		warn("[Forge Bridge] " .. tostring(err))
		pcall(post, job, { type = "error", message = tostring(err) })
	end
end

-- ------------------------------------------------------------ poll loop

-- v18: who else is in this Team Create place and who holds Rojo's sync lock, as poll parameters ("" in
-- a place nobody else can be in). Rojo's Studio plugin treats the lock as held while its Value is a
-- Player still in the place; the same test here, so Forge sees exactly what Rojo will refuse.
local ROJO_LOCK = "__Rojo_SessionLock"
local TEAM_MAX = 16
local function teamQuery(): string
	local ok, query = pcall(function()
		local players = Players:GetPlayers()
		if #players == 0 then
			return ""
		end
		local me = Players.LocalPlayer
		local others = {}
		for _, player in players do
			if player ~= me and #others < TEAM_MAX then
				table.insert(others, player.Name)
			end
		end
		local q = "&tc=1&tm=" .. HttpService:UrlEncode(table.concat(others, ","))
		local lock = ServerStorage:FindFirstChild(ROJO_LOCK)
		local holder = if lock and lock:IsA("ObjectValue") then lock.Value else nil
		if holder and holder:IsA("Player") and holder.Parent then
			if holder == me then
				q ..= "&rm=1"
			else
				q ..= "&rl=" .. HttpService:UrlEncode(holder.Name)
			end
		end
		return q
	end)
	return if ok and type(query) == "string" then query else ""
end

plugin.Unloading:Connect(function()
	alive = false
end)

task.spawn(function()
	while alive do
		if not enabled then
			task.wait(1)
			continue
		end
		local query = "/poll?v=" .. VERSION .. "&place=" .. HttpService:UrlEncode(game.Name) .. "&placeId=" .. tostring(game.PlaceId)
		-- v12: this window's sync state, so Forge can ask for a fresh check (see the header).
		local sentSession = sync.session or ""
		query ..= "&sync=" .. HttpService:UrlEncode(sentSession) .. "&probe=" .. SYNC_PROBE
		-- v18: the edit DataModel only (a playtest copy has its own players, or none).
		if isEditMode() then
			query ..= teamQuery()
		end
		if game.PlaceId == 0 then
			local link = nil
			pcall(function()
				link = ServerStorage:GetAttribute(LINK_ATTRIBUTE)
			end)
			if type(link) == "string" and link ~= "" then
				query ..= "&link=" .. HttpService:UrlEncode(link)
			end
		end
		local pollStart = os.clock()
		local ok, answer = request("GET", query)
		if not ok then
			local errText = tostring(answer)
			if string.find(errText, "Number of requests", 1, true) then
				warn("[Forge Bridge] Roblox Studio HTTP request limit reached; backing off")
				if sync.session then
					stopSync()
					sync.waitingForForge = true
				end
				connected = false
				task.wait(10)
				continue
			end
			if connected then
				print("[Forge Bridge] RBX Forge is not reachable; retrying")
			end
			-- Studio itself refused (permission denied, address blocked): say so once, or it looks like nothing happened.
			if errText ~= refusal and not string.find(errText, "ConnectFail", 1, true) then
				warn("[Forge Bridge] Studio could not reach RBX Forge: " .. string.sub(errText, 1, 200))
			end
			refusal = errText
			if sync.session then
				stopSync()
				sync.waitingForForge = true
			end
			connected = false
			task.wait(RETRY_SECONDS)
			continue
		end
		if not connected then
			connected = true
			refusal = ""
			print("[Forge Bridge] connected to RBX Forge")
		end
		if sync.waitingForForge then
			-- Forge is back (maybe restarted with a new session): fetch the config and resend everything.
			sync.waitingForForge = false
			sync.wanted = true
			sync.retryAt = 0
		end
		if type(answer) == "table" and answer.resync == true then
			-- Ignore a stale resync asked for an empty session when startSync is already running or finished.
			if (sync.session or "") == sentSession and not (sentSession == "" and sync.starting) then
				print("[Forge Bridge] Forge Sync: RBX Forge asked for a fresh check of this place")
				sync.waitingForForge = false
				sync.wanted = true
				sync.retryAt = 0
			end
		end
		if type(answer) == "table" and answer.pushPending == true then
			sync.pushPending = true
		end
		local hadJob = false
		if type(answer) == "table" and answer.job then
			hadJob = true
			if answer.job.kind == "delete" then
				runDeleteJob(answer.job)
			elseif answer.job.kind == "model" then
				runModelJob(answer.job)
			elseif answer.job.kind == "insert" then
				runInsertJob(answer.job)
			else
				runJob(answer.job)
			end
		end
		if not hadJob and os.clock() - pollStart < 0.5 then
			task.wait(0.5)
		end
	end
end)

task.spawn(syncLoop)

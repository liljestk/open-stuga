import { isAnalyticsDistribution, expectShape } from "@climate-twin/contracts";
import type { SpatialContextEvent, SpatialGroundTruth, SpatialSensorBinding, SpatialSensorCalibration } from "../../spatial/layers";
import type { LocationSuggestion, MeasurementHistoryPage, OutdoorTemperatureHistoryPage, SensorMeasurementPage, StugubyDetailResponse, StugubyInvitationCreated, StugubyListResponse, StugubyLocalMember, StugubyLocalPublicationCatalog, StugubyRemoteTelemetrySample, TpLinkHistoryExportJob, TpLinkHistoryExportJobsResponse } from "./response-types";
import type { ActionPlaybook, ActionRun, AlertEvent, AlertRule, AnalyticsCoverageResponse, AnalyticsQueryResponse, AppSession, AppleNotesGrantCreated, AppleNotesGrantSummary, AreaEquipment, AssistantAuthorizationPreview, AssistantAuthorizationRedirect, AssistantConnection, BackupOperationStatus, BugReportReceipt, BugReportRelaySettings, CalendarComparisonResponse, CloudflareSetupStartResult, CloudflareSetupStatusResponse, ConnectedDeviceState, CoordinateDefaults, DailyAnalyticsFindingsResponse, DataExportPreview, EnergyOptimizationReport, EquipmentAttachment, EquipmentLink, EquipmentTrackingBinding, ExportDestinationStatus, Floor, GreeDiscoveredDevice, HeatPumpState, HomeElectricityPricePoint, HomeEnergyCost, HomeEnergySummary, HomeMonitoringCollectionResponse, HomeMonitoringDetailResponse, HomePerformanceResponse, HostSystemHealth, House, HouseWeather, IntegrationDiscoveryJob, IntegrationStatus, IntegrationTestResult, LocalMcpRuntimeStartResult, LocalMcpRuntimeStatus, MaintenanceTask, MaintenanceTaskRevision, ManualObservation, MeasurementDefinition, MeasurementForecastPoint, MeasurementSample, MockScenario, MoistureResponseResult, Nexus433Binding, Nexus433Candidate, Nexus433Status, ObservationRevision, OpeningActivityResponse, OpeningStateObservation, OpeningStateSnapshot, OutdoorTemperatureSample, Property, PropertyArea, PropertyElectricityConfig, PropertyInventorySnapshot, PropertyNote, ScheduledDataExport, Sensor, SensorDataGap, SensorLabelDescriptor, SensorSnapshot, SetupDoctorReport, StaticParameter, StugubyPropertyAdoption, SystemStorageStatus, SystemUpdateStatus, TelegramDiscoveryResult, TenantInvitationCreated, TenantMemberSummary, TenantMembersResponse, ThermalIsolationResult, ThermalSimulationResult, TpLinkDiscoveredDevice, TrackedEquipmentState, TrackingCapabilities, TrackingEndpoint, TrackingMapSnapshot, TrackingProfileManifest, TuyaDiscoveredDevice } from "@climate-twin/contracts";
import type { StugubyMember, StugubyShareGrant, StugubySharedProperty, StugubySummary } from "@climate-twin/stuguby-protocol";
import { boolean, entity, fields, nullable, number, optional, string, type ResponseShape } from "./response-shapes";

// One descriptor per response entity: its required identifiers and the arrays and objects its
// consumers walk, with their JSON kinds. Plain scalars are left to the type: a missing one renders
// blank, while a missing list or object would fail deep inside a component.
export const integrationStatusShape = entity<IntegrationStatus>("IntegrationStatus", { homeAssistant: "object", tpLink: "object", webhook: "object", mock: "object", weather: "object" });
export const systemUpdateStatusShape = entity<SystemUpdateStatus>("SystemUpdateStatus", { latestRelease: "object|null", releases: "array", settings: "object", capability: "object", operation: "object|null", application: "object", host: "object", workflow: "object|null" });
export const propertyElectricityPricePointShape = fields({
  propertyId: string,
  startAt: string,
  endAt: string,
  rawPriceCentsPerKwh: number,
  spotMarginCentsPerKwh: optional(nullable(number)),
  effectivePriceCentsPerKwh: number,
  effectivePriceEurPerKwh: number,
  components: optional(fields({
    energyCentsPerKwh: nullable(number),
    networkCentsPerKwh: nullable(number),
    taxCentsPerKwh: nullable(number),
  })),
  fetchedAt: string,
});
export const houseShape = entity<House>("House", { id: "string", propertyId: "string", floors: "array" });
export const openingStateObservationShape = entity<OpeningStateObservation>("OpeningStateObservation", { id: "string", houseId: "string", floorId: "string", elementId: "string" });
export const sensorShape = entity<Sensor>("Sensor", { id: "string", houseId: "string", floorId: "string", tags: "array" });
export const appSessionShape = entity<AppSession>("AppSession", { principal: "object", tenant: "object", availableTenants: "array", grants: "array" });
export const stugubyShareGrantShape = entity<StugubyShareGrant>("StugubyShareGrant", { id: "string", stugubyId: "string", authorityNodeId: "string", publicationId: "string", audience: "object", datasets: "array", housePolicy: "object" });
export const actionRunShape = entity<ActionRun>("ActionRun", { id: "string", playbookId: "string", alertEventId: "string|null", maintenanceTaskId: "string|null", sensorId: "string" });
const comparisonMethodologyShape = fields({
  hvacExclusion: optional(fields({
    heatPumpCount: number,
    usableHours: number,
    confirmedActiveHours: number,
    possibleActiveHours: number,
    unknownHours: number,
    truncated: boolean,
  })),
});
const comparisonEntryShape = fields({ quality: fields({ durationHours: number }) });

function comparisonResultShape<T extends ThermalIsolationResult | MoistureResponseResult>(envelope: ResponseShape<T>): ResponseShape<T> {
  return (value, endpoint) => {
    const result = envelope(value, endpoint);
    comparisonMethodologyShape(result.methodology, endpoint);
    for (const entry of result.entries) comparisonEntryShape(entry, endpoint);
    return result;
  };
}

export const thermalIsolationResultShape = comparisonResultShape(entity<ThermalIsolationResult>(
  "ThermalIsolationResult", { houseId: "string", entries: "array", insights: "array", methodology: "object" },
));
export const moistureResponseResultShape = comparisonResultShape(entity<MoistureResponseResult>(
  "MoistureResponseResult", { houseId: "string", entries: "array", insights: "array", methodology: "object" },
));
export const connectedDeviceStateShape = entity<ConnectedDeviceState>("ConnectedDeviceState", { id: "string", connectionId: "string", houseId: "string", equipmentId: "string|null", profileId: "string", capabilities: "object", color: "object|null", floorId: "string|null", roomId: "string|null" });
export const heatPumpStateShape = entity<HeatPumpState>("HeatPumpState", { connectionId: "string", houseId: "string", equipmentId: "string|null", deviceId: "string", diagnostics: "object", floorId: "string|null", roomId: "string|null" });
export const propertyElectricityConfigShape = entity<PropertyElectricityConfig>("PropertyElectricityConfig", { propertyId: "string" });
export const integrationTestResultShape = entity<IntegrationTestResult>("IntegrationTestResult", { ok: "boolean", message: "string" });
export const maintenanceTaskShape = entity<MaintenanceTask>("MaintenanceTask", { id: "string", propertyId: "string", houseId: "string|null", floorId: "string|null", observationIds: "array" });
export const nexus433BindingShape = entity<Nexus433Binding>("Nexus433Binding", { id: "string", sensorId: "string", senderId: "string" });
export const stugubySummaryShape = entity<StugubySummary>("StugubySummary", { id: "string", coordinatorNodeId: "string" });
export const stugubyPropertyAdoptionShape = entity<StugubyPropertyAdoption>("StugubyPropertyAdoption", { stugubyId: "string", localPropertyId: "string" });
export const scheduledDataExportShape = entity<ScheduledDataExport>("ScheduledDataExport", { id: "string", houseId: "string", sensorIds: "array", measurementIds: "array", ownerEmail: "string|null", destination: "string" });
export const alertRuleShape = entity<AlertRule>("AlertRule", { id: "string", sensorId: "string|null" });
export const homePerformanceResponseShape = entity<HomePerformanceResponse>("HomePerformanceResponse", { houseId: "string", exposure: "object", recovery: "object", openingEffectiveness: "object", energy: "object", maintenance: "object", sensorHealth: "object", limitations: "array", warnings: "array", cache: "object" });
export const homeElectricityPricePointShape = entity<HomeElectricityPricePoint>("HomeElectricityPricePoint", { startAt: "string", endAt: "string", effectivePriceCentsPerKwh: "number", effectivePriceEurPerKwh: "number", fetchedAt: "string" });
export const areaEquipmentShape = entity<AreaEquipment>("AreaEquipment", { id: "string", propertyId: "string", areaId: "string|null" });
export const equipmentLinkShape = entity<EquipmentLink>("EquipmentLink", { id: "string", equipmentId: "string" });
export const equipmentTrackingBindingShape = entity<EquipmentTrackingBinding>("EquipmentTrackingBinding", { id: "string", propertyId: "string", equipmentId: "string", endpointId: "string", observerId: "string|null" });
export const openingStateSnapshotShape = entity<OpeningStateSnapshot>("OpeningStateSnapshot", { houseId: "string", states: "array" });
export const manualObservationShape = entity<ManualObservation>("ManualObservation", { id: "string", houseId: "string", floorId: "string", sensorId: "string|null" });
export const measurementSampleShape = entity<MeasurementSample>("MeasurementSample", { sensorId: "string" });
export const nexus433StatusShape = entity<Nexus433Status>("Nexus433Status", { houseId: "string", capability: "object", operation: "object|null" });
export const propertyShape = entity<Property>("Property", { id: "string", defaultHouseId: "string|null", location: "object|null" });
export const propertyAreaShape = entity<PropertyArea>("PropertyArea", { id: "string", propertyId: "string", polygon: "array" });
export const propertyNoteShape = entity<PropertyNote>("PropertyNote", { id: "string", propertyId: "string", houseId: "string|null", areaId: "string|null", equipmentId: "string|null" });
export const localMcpRuntimeStatusShape = entity<LocalMcpRuntimeStatus>("LocalMcpRuntimeStatus", { state: "string", endpointPath: "string", pid: "number|null", startedAt: "string|null", toolCount: "number|null", serverVersion: "string|null", errorCode: "string|null", accessTokenIssued: "boolean" });
export const assistantAuthorizationPreviewShape = entity<AssistantAuthorizationPreview>("AssistantAuthorizationPreview", { assistant: "string", clientName: "string|null", redirectOrigin: "string", scope: "string" });
export const assistantAuthorizationRedirectShape = entity<AssistantAuthorizationRedirect>("AssistantAuthorizationRedirect", { redirectUrl: "string" });
export const assistantConnectionShape = entity<AssistantConnection>("AssistantConnection", { id: "string", assistant: "string", clientName: "string|null", approvedBy: "string", createdAt: "string", lastUsedAt: "string|null" });
export const systemStorageStatusShape = entity<SystemStorageStatus>("SystemStorageStatus", { settings: "object", allowedRoots: "array", capability: "object", operation: "object|null" });
export const exportDestinationStatusShape = entity<ExportDestinationStatus>("ExportDestinationStatus", { selected: "string", ready: "boolean", nasConnected: "boolean", accounts: "array", connection: "object|null" });
export const backupOperationStatusShape = entity<BackupOperationStatus>("BackupOperationStatus", { requestId: "string|null" });
export const alertEventShape = entity<AlertEvent>("AlertEvent", { id: "string", ruleId: "string", sensorId: "string" });
export const dailyAnalyticsFindingsResponseShape = entity<DailyAnalyticsFindingsResponse>("DailyAnalyticsFindingsResponse", { snapshot: "object|null", status: "object" });
export const openingActivityResponseShape = entity<OpeningActivityResponse>("OpeningActivityResponse", { requestId: "string", houseId: "string", range: "object", series: "array", warnings: "array", provenance: "object" });
export const calendarComparisonResponseShape = entity<CalendarComparisonResponse>("CalendarComparisonResponse", { requestId: "string", houseId: "string", measurementId: "string", anchor: "object", qualityFilter: "object", candidates: "array", selectedPeriods: "array", series: "array", comparisons: "array", warnings: "array", provenance: "object" });
export const homeMonitoringCollectionResponseShape = entity<HomeMonitoringCollectionResponse>("HomeMonitoringCollectionResponse", { houses: "array", algorithm: "object", warnings: "array", provenance: "object", evidenceSources: "array" });
export const homeMonitoringDetailResponseShape = entity<HomeMonitoringDetailResponse>("HomeMonitoringDetailResponse", { house: "object", sensorCoverage: "array", insights: "array", algorithm: "object", warnings: "array", provenance: "object", evidenceSources: "array" });
export const analyticsCoverageResponseShape = entity<AnalyticsCoverageResponse>("AnalyticsCoverageResponse", { requestId: "string", range: "object", series: "array" });
const analyticsQueryEnvelope = entity<AnalyticsQueryResponse>("AnalyticsQueryResponse", { requestId: "string", resolvedRange: "object", series: "array", summaries: "array", quality: "object", provenance: "array", warnings: "array", cache: "object" });
export const analyticsQueryResponseShape: typeof analyticsQueryEnvelope = (value, endpoint) => {
  const parsed = analyticsQueryEnvelope(value, endpoint);
  for (const series of parsed.series) {
    if (series.distribution !== undefined) expectShape(series.distribution, isAnalyticsDistribution, endpoint);
  }
  return parsed;
};
export const thermalSimulationResultShape = entity<ThermalSimulationResult>("ThermalSimulationResult", { houseId: "string", sensorId: "string", calibration: "object", points: "array" });
export const homeEnergyCostShape = entity<HomeEnergyCost>("HomeEnergyCost", { houseId: "string", sensorId: "string", costBreakdown: "object|null" });
export const homeEnergySummaryShape = entity<HomeEnergySummary>("HomeEnergySummary", { houseId: "string", costBreakdown: "object|null", contributions: "array" });
export const energyOptimizationReportShape = entity<EnergyOptimizationReport>("EnergyOptimizationReport", { propertyId: "string", suggestedWindows: "array", insights: "array", limitations: "array" });
export const equipmentAttachmentShape = entity<EquipmentAttachment>("EquipmentAttachment", { id: "string", equipmentId: "string" });
export const trackingCapabilitiesShape = entity<TrackingCapabilities>("TrackingCapabilities", { flags: "object", observerTypes: "array" });
export const trackingProfileManifestShape = entity<TrackingProfileManifest>("TrackingProfileManifest", { profiles: "array" });
export const trackingEndpointShape = entity<TrackingEndpoint>("TrackingEndpoint", { id: "string", tenantId: "string", propertyId: "string", profileId: "string", observerScopeId: "string|null", telemetry: "object" });
export const trackingMapSnapshotShape = entity<TrackingMapSnapshot>("TrackingMapSnapshot", { propertyId: "string", settings: "object", zones: "array", gateways: "array", equipment: "array", members: "array" });
export const houseWeatherShape = entity<HouseWeather>("HouseWeather", { houseId: "string", location: "object", current: "object|null", observationStation: "object|null", forecast: "array", warnings: "array", unavailable: "array" });
export const outdoorTemperatureHistoryPageShape = entity<OutdoorTemperatureHistoryPage>("OutdoorTemperatureHistoryPage", { samples: "array" });
export const outdoorTemperatureSampleShape = entity<OutdoorTemperatureSample>("OutdoorTemperatureSample", { houseId: "string", stationId: "string|null" });
export const locationSuggestionShape = entity<LocationSuggestion>("LocationSuggestion", { id: "string" });
export const coordinateDefaultsShape = entity<CoordinateDefaults>("CoordinateDefaults", { timezone: "string", source: "string" });
export const integrationDiscoveryJobShape = entity<IntegrationDiscoveryJob>("IntegrationDiscoveryJob", { id: "string", houseId: "string", result: "object|null" });
export const telegramDiscoveryResultShape = entity<TelegramDiscoveryResult>("TelegramDiscoveryResult", { chats: "array" });
export const appleNotesGrantCreatedShape = entity<AppleNotesGrantCreated>("AppleNotesGrantCreated", { integration: "object", id: "string", houseId: "string" });
export const tpLinkHistoryExportJobsResponseShape = entity<TpLinkHistoryExportJobsResponse>("TpLinkHistoryExportJobsResponse", { automation: "object", jobs: "array" });
export const tpLinkHistoryExportJobShape = entity<TpLinkHistoryExportJob>("TpLinkHistoryExportJob", { id: "string", sensorId: "string", deviceId: "string", mailboxMessageId: "string|null" });
export const staticParameterShape = entity<StaticParameter>("StaticParameter", { id: "string", houseId: "string", scopeId: "string" });
export const measurementHistoryPageShape = entity<MeasurementHistoryPage>("MeasurementHistoryPage", { samples: "array" });
export const sensorMeasurementPageShape = entity<SensorMeasurementPage>("SensorMeasurementPage", { samples: "array" });
export const measurementForecastPointShape = entity<MeasurementForecastPoint>("MeasurementForecastPoint", { sensorId: "string" });
export const nexus433CandidateShape = entity<Nexus433Candidate>("Nexus433Candidate", { id: "string", senderId: "string", sample: "object" });
export const propertyInventorySnapshotShape = entity<PropertyInventorySnapshot>("PropertyInventorySnapshot", { propertyId: "string", areas: "array", equipment: "array", attachments: "array", links: "array" });
export const sensorLabelDescriptorShape = entity<SensorLabelDescriptor>("SensorLabelDescriptor", { sensorId: "string" });
export const measurementDefinitionShape = entity<MeasurementDefinition>("MeasurementDefinition", { id: "string", labels: "object" });
export const tenantMembersResponseShape = entity<TenantMembersResponse>("TenantMembersResponse", { members: "array", invitations: "array" });
export const tenantInvitationCreatedShape = entity<TenantInvitationCreated>("TenantInvitationCreated", { invitation: "object" });
export const tenantMemberSummaryShape = entity<TenantMemberSummary>("TenantMemberSummary", { grants: "array" });
export const spatialSensorBindingShape = entity<SpatialSensorBinding>("SpatialSensorBinding", { sensorId: "string", zoneId: "string", frameId: "string", position: "object" });
export const spatialSensorCalibrationShape = entity<SpatialSensorCalibration>("SpatialSensorCalibration", { sensorId: "string" });
export const spatialContextEventShape = entity<SpatialContextEvent>("SpatialContextEvent", { id: "string" });
export const spatialGroundTruthShape = entity<SpatialGroundTruth>("SpatialGroundTruth", { id: "string" });
export const stugubyListResponseShape = entity<StugubyListResponse>("StugubyListResponse", { identity: "object", stugubys: "array" });
export const stugubyDetailResponseShape = entity<StugubyDetailResponse>("StugubyDetailResponse", { stuguby: "object", members: "array", invitations: "array", grants: "array", sharedProperty: "object|null", propertyAdoption: "object|null", propertyConflicts: "array", propertyCommandCounts: "object", homeCommandCounts: "object", homeProjections: "array", authorityTransfers: "array", remoteResources: "array", deletionReceipts: "array", audit: "array" });
export const stugubyInvitationCreatedShape = entity<StugubyInvitationCreated>("StugubyInvitationCreated", { id: "string", stugubyId: "string" });
export const stugubyMemberShape = entity<StugubyMember>("StugubyMember", { stugubyId: "string", nodeId: "string" });
export const stugubyLocalMemberShape = entity<StugubyLocalMember>("StugubyLocalMember", { stugubyId: "string", nodeId: "string" });
export const stugubySharedPropertyShape = entity<StugubySharedProperty>("StugubySharedProperty", { stugubyId: "string", location: "object|null", areas: "array", equipment: "array", notes: "array", maintenance: "array", designatedSuccessorNodeId: "string|null" });
export const stugubyLocalPublicationCatalogShape = entity<StugubyLocalPublicationCatalog>("StugubyLocalPublicationCatalog", { house: "object", sensors: "array" });
export const stugubyRemoteTelemetrySampleShape = entity<StugubyRemoteTelemetrySample>("StugubyRemoteTelemetrySample", { authorityNodeId: "string", publicationId: "string", sensorPublicationId: "string", metricId: "string" });
export const hostSystemHealthShape = entity<HostSystemHealth>("HostSystemHealth", { cpu: "object", memory: "object", storage: "object", database: "object", alerts: "array" });
export const localMcpRuntimeStartResultShape = entity<LocalMcpRuntimeStartResult>("LocalMcpRuntimeStartResult", { accessToken: "string|null", state: "string", endpointPath: "string", pid: "number|null", startedAt: "string|null", toolCount: "number|null", serverVersion: "string|null", errorCode: "string|null", accessTokenIssued: "boolean" });
export const cloudflareSetupStatusResponseShape = entity<CloudflareSetupStatusResponse>("CloudflareSetupStatusResponse", { capability: "object", configuration: "object", operation: "object|null" });
export const cloudflareSetupStartResultShape = entity<CloudflareSetupStartResult>("CloudflareSetupStartResult", { operation: "object" });
export const setupDoctorReportShape = entity<SetupDoctorReport>("SetupDoctorReport", { checks: "array" });
export const dataExportPreviewShape = entity<DataExportPreview>("DataExportPreview", { counts: "object", sensitiveCategories: "array" });
export const actionPlaybookShape = entity<ActionPlaybook>("ActionPlaybook", { id: "string", instructions: "array" });
export const appleNotesGrantSummaryShape = entity<AppleNotesGrantSummary>("AppleNotesGrantSummary", { id: "string", houseId: "string" });
export const greeDiscoveredDeviceShape = entity<GreeDiscoveredDevice>("GreeDiscoveredDevice", { transport: "string", host: "string", port: "number", mac: "string", name: "string|null", brand: "string|null", model: "string|null", version: "string|null" });
export const maintenanceTaskRevisionShape = entity<MaintenanceTaskRevision>("MaintenanceTaskRevision", { maintenanceTaskId: "string", changedFields: "array", snapshot: "object" });
export const mockScenarioShape = entity<MockScenario>("MockScenario", { id: "string" });
export const observationRevisionShape = entity<ObservationRevision>("ObservationRevision", { observationId: "string", changedFields: "array", snapshot: "object" });
export const sensorDataGapShape = entity<SensorDataGap>("SensorDataGap", { id: "number", sensorId: "string" });
export const sensorSnapshotShape = entity<SensorSnapshot>("SensorSnapshot", { reading: "object|null", id: "string", houseId: "string", floorId: "string", tags: "array" });
export const tpLinkDiscoveredDeviceShape = entity<TpLinkDiscoveredDevice>("TpLinkDiscoveredDevice", { deviceId: "string", mappedSensorId: "string|null" });
export const trackedEquipmentStateShape = entity<TrackedEquipmentState>("TrackedEquipmentState", { equipment: "object", endpoint: "object", binding: "object", position: "object|null" });
export const tuyaDiscoveredDeviceShape = entity<TuyaDiscoveredDevice>("TuyaDiscoveredDevice", { deviceId: "string" });
export const bugReportReceiptShape = entity<BugReportReceipt>("BugReportReceipt", { reportId: "string" });
export const bugReportRelaySettingsShape = entity<BugReportRelaySettings>("BugReportRelaySettings", { configured: "boolean", url: "string|null", source: "string|null", updatedAt: "string|null", editable: "boolean" });
export const floorShape = entity<Floor>("Floor", { id: "string", walls: "array", rooms: "array" });

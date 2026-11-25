
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "graphql_public": {
          Tables: {
            [_ in never]: never
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "graphql":
{ Args: { "extensions"?: Json,"operationName"?: string,"query"?: string,"variables"?: Json }; Returns: Json
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        },"public": {
          Tables: {
            "access_grant_reviews": {
                  Row: {
                    "decision": string,"grant_id": string,"id": string,"note": string | null,"org_id": string,"reviewed_at": string,"reviewed_by": string
                  }
                  ComputedFields: never
                  Insert: {
                    "decision": string,"grant_id": string,"id"?: string,"note"?: string | null,"org_id": string,"reviewed_at"?: string,"reviewed_by": string
                  }
                  Update: {
                    "decision"?: string,"grant_id"?: string,"id"?: string,"note"?: string | null,"org_id"?: string,"reviewed_at"?: string,"reviewed_by"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "access_grant_reviews_grant_id_fkey"
      columns: ["grant_id"]
isOneToOne: false
      referencedRelation: "access_grants"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "access_grant_reviews_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"access_grants": {
                  Row: {
                    "asset_id": string | null,"camera_id": string | null,"capability": string,"cluster_id": string | null,"granted_at": string,"granted_by": string | null,"id": string,"location_id": string | null,"needs_review": boolean,"org_id": string,"reason": string | null,"recorder_id": string | null,"region_id": string | null,"revoke_reason": string | null,"revoked_at": string | null,"revoked_by": string | null,"scope_id": string | null,"scope_kind": string,"source": string,"user_id": string,"valid_from": string,"valid_until": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id"?: string | null,"camera_id"?: string | null,"capability": string,"cluster_id"?: string | null,"granted_at"?: string,"granted_by"?: string | null,"id"?: string,"location_id"?: string | null,"needs_review"?: boolean,"org_id": string,"reason"?: string | null,"recorder_id"?: string | null,"region_id"?: string | null,"revoke_reason"?: string | null,"revoked_at"?: string | null,"revoked_by"?: string | null,"scope_id"?: string | null,"scope_kind": string,"source"?: string,"user_id": string,"valid_from"?: string,"valid_until"?: string | null
                  }
                  Update: {
                    "asset_id"?: string | null,"camera_id"?: string | null,"capability"?: string,"cluster_id"?: string | null,"granted_at"?: string,"granted_by"?: string | null,"id"?: string,"location_id"?: string | null,"needs_review"?: boolean,"org_id"?: string,"reason"?: string | null,"recorder_id"?: string | null,"region_id"?: string | null,"revoke_reason"?: string | null,"revoked_at"?: string | null,"revoked_by"?: string | null,"scope_id"?: string | null,"scope_kind"?: string,"source"?: string,"user_id"?: string,"valid_from"?: string,"valid_until"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "access_grants_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "access_grants_camera_fk"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "camera_endpoints"
      referencedColumns: ["camera_id","org_id"]
    },{
      foreignKeyName: "access_grants_camera_fk"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "cameras"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "access_grants_capability_fkey"
      columns: ["capability"]
isOneToOne: false
      referencedRelation: "capabilities"
      referencedColumns: ["key"]
    },{
      foreignKeyName: "access_grants_cluster_fk"
      columns: ["cluster_id","org_id"]
isOneToOne: false
      referencedRelation: "clusters"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "access_grants_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "access_grants_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "access_grants_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "access_grants_org_fk"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "access_grants_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_endpoints"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "access_grants_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_status"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "access_grants_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorders"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "access_grants_region_fk"
      columns: ["region_id","org_id"]
isOneToOne: false
      referencedRelation: "regions"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"access_migration_report": {
                  Row: {
                    "created_at": string,"id": string,"new_grants": NonNullable<Json>,"note": string | null,"old_model": NonNullable<Json>,"org_id": string,"run_id": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"new_grants": NonNullable<Json>,"note"?: string | null,"old_model": NonNullable<Json>,"org_id": string,"run_id": string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"new_grants"?: NonNullable<Json>,"note"?: string | null,"old_model"?: NonNullable<Json>,"org_id"?: string,"run_id"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "access_migration_report_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"address_spaces": {
                  Row: {
                    "created_at": string,"id": string,"kind": string,"location_id": string | null,"name": string,"notes": string | null,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"kind": string,"location_id"?: string | null,"name": string,"notes"?: string | null,"org_id": string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"kind"?: string,"location_id"?: string | null,"name"?: string,"notes"?: string | null,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "address_spaces_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "address_spaces_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "address_spaces_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "address_spaces_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"admin_audit_log": {
                  Row: {
                    "action": string,"actor_id": string | null,"created_at": string,"detail": NonNullable<Json>,"entity_id": string | null,"entity_type": string | null,"id": string,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"actor_id"?: string | null,"created_at"?: string,"detail"?: NonNullable<Json>,"entity_id"?: string | null,"entity_type"?: string | null,"id"?: string,"org_id": string
                  }
                  Update: {
                    "action"?: string,"actor_id"?: string | null,"created_at"?: string,"detail"?: NonNullable<Json>,"entity_id"?: string | null,"entity_type"?: string | null,"id"?: string,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "admin_audit_log_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"asset_dependencies": {
                  Row: {
                    "child_asset_id": string,"created_at": string,"id": string,"kind": string,"org_id": string,"parent_asset_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "child_asset_id": string,"created_at"?: string,"id"?: string,"kind": string,"org_id": string,"parent_asset_id": string
                  }
                  Update: {
                    "child_asset_id"?: string,"created_at"?: string,"id"?: string,"kind"?: string,"org_id"?: string,"parent_asset_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "asset_dependencies_child_fk"
      columns: ["child_asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "asset_dependencies_parent_fk"
      columns: ["parent_asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"asset_endpoints": {
                  Row: {
                    "address_space_id": string,"asset_id": string,"created_at": string,"host": string,"id": string,"org_id": string,"port": number | null,"purpose": string,"retired_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "address_space_id": string,"asset_id": string,"created_at"?: string,"host": string,"id"?: string,"org_id": string,"port"?: number | null,"purpose": string,"retired_at"?: string | null
                  }
                  Update: {
                    "address_space_id"?: string,"asset_id"?: string,"created_at"?: string,"host"?: string,"id"?: string,"org_id"?: string,"port"?: number | null,"purpose"?: string,"retired_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "asset_endpoints_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "asset_endpoints_space_fk"
      columns: ["address_space_id","org_id"]
isOneToOne: false
      referencedRelation: "address_spaces"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"assets": {
                  Row: {
                    "address_space_id": string | null,"archived_at": string | null,"archived_was_enabled": boolean | null,"assigned_profile_id": string | null,"attached_recorder_id": string | null,"capability_discovered_at": string | null,"config_owner": string | null,"created_at": string,"credential_ref": string | null,"criticality": string | null,"enabled": boolean,"firmware": string | null,"id": string,"ip": string | null,"is_recorder": boolean,"last_inventory_at": string | null,"lifecycle_state": string,"location_id": string | null,"mac": string | null,"management_mode": string | null,"model": string | null,"name": string,"notes": string | null,"org_id": string,"owner": string | null,"role": string | null,"serial": string | null,"tcp_port": number | null,"type": Database["public"]['Enums']["device_type"],"updated_at": string,"vendor": string | null,"warranty_until": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "address_space_id"?: string | null,"archived_at"?: string | null,"archived_was_enabled"?: boolean | null,"assigned_profile_id"?: string | null,"attached_recorder_id"?: string | null,"capability_discovered_at"?: string | null,"config_owner"?: string | null,"created_at"?: string,"credential_ref"?: string | null,"criticality"?: string | null,"enabled"?: boolean,"firmware"?: string | null,"id"?: string,"ip"?: string | null,"is_recorder"?: boolean,"last_inventory_at"?: string | null,"lifecycle_state"?: string,"location_id"?: string | null,"mac"?: string | null,"management_mode"?: string | null,"model"?: string | null,"name": string,"notes"?: string | null,"org_id": string,"owner"?: string | null,"role"?: string | null,"serial"?: string | null,"tcp_port"?: number | null,"type": Database["public"]['Enums']["device_type"],"updated_at"?: string,"vendor"?: string | null,"warranty_until"?: string | null
                  }
                  Update: {
                    "address_space_id"?: string | null,"archived_at"?: string | null,"archived_was_enabled"?: boolean | null,"assigned_profile_id"?: string | null,"attached_recorder_id"?: string | null,"capability_discovered_at"?: string | null,"config_owner"?: string | null,"created_at"?: string,"credential_ref"?: string | null,"criticality"?: string | null,"enabled"?: boolean,"firmware"?: string | null,"id"?: string,"ip"?: string | null,"is_recorder"?: boolean,"last_inventory_at"?: string | null,"lifecycle_state"?: string,"location_id"?: string | null,"mac"?: string | null,"management_mode"?: string | null,"model"?: string | null,"name"?: string,"notes"?: string | null,"org_id"?: string,"owner"?: string | null,"role"?: string | null,"serial"?: string | null,"tcp_port"?: number | null,"type"?: Database["public"]['Enums']["device_type"],"updated_at"?: string,"vendor"?: string | null,"warranty_until"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "assets_attached_recorder_fk"
      columns: ["attached_recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_endpoints"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "assets_attached_recorder_fk"
      columns: ["attached_recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_status"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "assets_attached_recorder_fk"
      columns: ["attached_recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorders"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "assets_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "assets_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "assets_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "assets_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "assets_space_fk"
      columns: ["address_space_id","org_id"]
isOneToOne: false
      referencedRelation: "address_spaces"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"auth_events": {
                  Row: {
                    "actor_id": string | null,"at": string,"detail": NonNullable<Json>,"email_hash": string | null,"event": string,"id": string,"ip": string | null,"org_id": string | null,"user_agent": string | null,"user_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "actor_id"?: string | null,"at"?: string,"detail"?: NonNullable<Json>,"email_hash"?: string | null,"event": string,"id"?: string,"ip"?: string | null,"org_id"?: string | null,"user_agent"?: string | null,"user_id"?: string | null
                  }
                  Update: {
                    "actor_id"?: string | null,"at"?: string,"detail"?: NonNullable<Json>,"email_hash"?: string | null,"event"?: string,"id"?: string,"ip"?: string | null,"org_id"?: string | null,"user_agent"?: string | null,"user_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "auth_events_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_asset_blobs": {
                  Row: {
                    "asset_id": string,"bytes": string,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id": string,"bytes": string,"org_id": string
                  }
                  Update: {
                    "asset_id"?: string,"bytes"?: string,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_asset_blobs_asset_id_fkey"
      columns: ["asset_id"]
isOneToOne: true
      referencedRelation: "branding_assets"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_asset_blobs_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_assets": {
                  Row: {
                    "archived_at": string | null,"archived_by": string | null,"created_at": string,"created_by": string,"family_id": string,"format": string,"height": number,"id": string,"metadata_removed": (string)[],"name": string,"org_id": string,"sha256": string,"size_bytes": number,"version": number,"width": number
                  }
                  ComputedFields: never
                  Insert: {
                    "archived_at"?: string | null,"archived_by"?: string | null,"created_at"?: string,"created_by": string,"family_id": string,"format": string,"height": number,"id"?: string,"metadata_removed"?: (string)[],"name": string,"org_id": string,"sha256": string,"size_bytes": number,"version": number,"width": number
                  }
                  Update: {
                    "archived_at"?: string | null,"archived_by"?: string | null,"created_at"?: string,"created_by"?: string,"family_id"?: string,"format"?: string,"height"?: number,"id"?: string,"metadata_removed"?: (string)[],"name"?: string,"org_id"?: string,"sha256"?: string,"size_bytes"?: number,"version"?: number,"width"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_assets_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_deliveries": {
                  Row: {
                    "effective_at": string,"endpoint_id": string,"online_at_publish": boolean,"org_id": string,"received_at": string,"staged_at": string | null,"verified_at": string | null,"version_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "effective_at": string,"endpoint_id": string,"online_at_publish": boolean,"org_id": string,"received_at": string,"staged_at"?: string | null,"verified_at"?: string | null,"version_id": string
                  }
                  Update: {
                    "effective_at"?: string,"endpoint_id"?: string,"online_at_publish"?: boolean,"org_id"?: string,"received_at"?: string,"staged_at"?: string | null,"verified_at"?: string | null,"version_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_deliveries_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "branding_deliveries_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_deliveries_version_id_fkey"
      columns: ["version_id"]
isOneToOne: false
      referencedRelation: "branding_policy_versions"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_endpoint_state": {
                  Row: {
                    "endpoint_id": string,"observed_at": string | null,"org_id": string,"reason": string | null,"received_at": string,"staged_at": string | null,"state": string,"state_at": string,"updated_at": string,"verified_at": string | null,"version_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "endpoint_id": string,"observed_at"?: string | null,"org_id": string,"reason"?: string | null,"received_at"?: string,"staged_at"?: string | null,"state": string,"state_at"?: string,"updated_at"?: string,"verified_at"?: string | null,"version_id": string
                  }
                  Update: {
                    "endpoint_id"?: string,"observed_at"?: string | null,"org_id"?: string,"reason"?: string | null,"received_at"?: string,"staged_at"?: string | null,"state"?: string,"state_at"?: string,"updated_at"?: string,"verified_at"?: string | null,"version_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_endpoint_state_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: true
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "branding_endpoint_state_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_endpoint_state_version_id_fkey"
      columns: ["version_id"]
isOneToOne: false
      referencedRelation: "branding_policy_versions"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_policies": {
                  Row: {
                    "created_at": string,"created_by": string,"current_version_id": string | null,"id": string,"name": string,"org_id": string,"scope_id": string,"scope_kind": string,"status": string,"withdraw_reason": string | null,"withdrawn_at": string | null,"withdrawn_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by": string,"current_version_id"?: string | null,"id"?: string,"name": string,"org_id": string,"scope_id": string,"scope_kind": string,"status"?: string,"withdraw_reason"?: string | null,"withdrawn_at"?: string | null,"withdrawn_by"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string,"current_version_id"?: string | null,"id"?: string,"name"?: string,"org_id"?: string,"scope_id"?: string,"scope_kind"?: string,"status"?: string,"withdraw_reason"?: string | null,"withdrawn_at"?: string | null,"withdrawn_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_policies_current_fk"
      columns: ["current_version_id"]
isOneToOne: false
      referencedRelation: "branding_policy_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_policies_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_policy_versions": {
                  Row: {
                    "id": string,"mode": string,"note": string | null,"org_id": string,"policy_id": string,"published_at": string,"published_by": string,"screensaver_saver": string | null,"screensaver_secure": boolean | null,"screensaver_timeout_sec": number | null,"slideshow": Json | null,"version": number,"wallpaper_asset_id": string | null,"wallpaper_format": string | null,"wallpaper_sha256": string | null,"wallpaper_style": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "id"?: string,"mode": string,"note"?: string | null,"org_id": string,"policy_id": string,"published_at"?: string,"published_by": string,"screensaver_saver"?: string | null,"screensaver_secure"?: boolean | null,"screensaver_timeout_sec"?: number | null,"slideshow"?: Json | null,"version": number,"wallpaper_asset_id"?: string | null,"wallpaper_format"?: string | null,"wallpaper_sha256"?: string | null,"wallpaper_style"?: string | null
                  }
                  Update: {
                    "id"?: string,"mode"?: string,"note"?: string | null,"org_id"?: string,"policy_id"?: string,"published_at"?: string,"published_by"?: string,"screensaver_saver"?: string | null,"screensaver_secure"?: boolean | null,"screensaver_timeout_sec"?: number | null,"slideshow"?: Json | null,"version"?: number,"wallpaper_asset_id"?: string | null,"wallpaper_format"?: string | null,"wallpaper_sha256"?: string | null,"wallpaper_style"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_policy_versions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_policy_versions_policy_id_fkey"
      columns: ["policy_id"]
isOneToOne: false
      referencedRelation: "branding_policies"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_policy_versions_wallpaper_asset_id_fkey"
      columns: ["wallpaper_asset_id"]
isOneToOne: false
      referencedRelation: "branding_assets"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_session_state": {
                  Row: {
                    "attempts": number,"drift": boolean,"endpoint_id": string,"id": string,"observed_at": string,"org_id": string,"readback": Json | null,"reason": string | null,"session_id": number | null,"session_kind": string,"state": string,"state_at": string,"updated_at": string,"user_sid": string,"verified_at": string | null,"version_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempts"?: number,"drift"?: boolean,"endpoint_id": string,"id"?: string,"observed_at": string,"org_id": string,"readback"?: Json | null,"reason"?: string | null,"session_id"?: number | null,"session_kind"?: string,"state": string,"state_at"?: string,"updated_at"?: string,"user_sid": string,"verified_at"?: string | null,"version_id": string
                  }
                  Update: {
                    "attempts"?: number,"drift"?: boolean,"endpoint_id"?: string,"id"?: string,"observed_at"?: string,"org_id"?: string,"readback"?: Json | null,"reason"?: string | null,"session_id"?: number | null,"session_kind"?: string,"state"?: string,"state_at"?: string,"updated_at"?: string,"user_sid"?: string,"verified_at"?: string | null,"version_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_session_state_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "branding_session_state_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "branding_session_state_version_id_fkey"
      columns: ["version_id"]
isOneToOne: false
      referencedRelation: "branding_policy_versions"
      referencedColumns: ["id"]
    }
                  ]
                },"branding_settings": {
                  Row: {
                    "delivery_target_sec": number,"org_id": string,"updated_at": string,"updated_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "delivery_target_sec"?: number,"org_id": string,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Update: {
                    "delivery_target_sec"?: number,"org_id"?: string,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "branding_settings_org_id_fkey"
      columns: ["org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"camera_channel_mappings": {
                  Row: {
                    "camera_id": string,"channel": number,"created_at": string,"created_by": string | null,"id": string,"org_id": string,"recorder_id": string,"valid_from": string,"valid_to": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "camera_id": string,"channel": number,"created_at"?: string,"created_by"?: string | null,"id"?: string,"org_id": string,"recorder_id": string,"valid_from"?: string,"valid_to"?: string | null
                  }
                  Update: {
                    "camera_id"?: string,"channel"?: number,"created_at"?: string,"created_by"?: string | null,"id"?: string,"org_id"?: string,"recorder_id"?: string,"valid_from"?: string,"valid_to"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "camera_channel_mappings_camera_fk"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "camera_endpoints"
      referencedColumns: ["camera_id","org_id"]
    },{
      foreignKeyName: "camera_channel_mappings_camera_fk"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "cameras"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "camera_channel_mappings_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_endpoints"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "camera_channel_mappings_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_status"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "camera_channel_mappings_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorders"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"camera_group_items": {
                  Row: {
                    "added_at": string,"camera_id": string,"group_id": string,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "added_at"?: string,"camera_id": string,"group_id": string,"org_id": string
                  }
                  Update: {
                    "added_at"?: string,"camera_id"?: string,"group_id"?: string,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "camera_group_items_camera_id_org_id_fkey"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "camera_endpoints"
      referencedColumns: ["camera_id","org_id"]
    },{
      foreignKeyName: "camera_group_items_camera_id_org_id_fkey"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "cameras"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "camera_group_items_group_id_org_id_fkey"
      columns: ["group_id","org_id"]
isOneToOne: false
      referencedRelation: "camera_groups"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"camera_group_rules": {
                  Row: {
                    "created_at": string,"created_by": string | null,"group_id": string,"id": string,"kind": string,"name_contains": string | null,"org_id": string,"ref_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"group_id": string,"id"?: string,"kind": string,"name_contains"?: string | null,"org_id": string,"ref_id"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"group_id"?: string,"id"?: string,"kind"?: string,"name_contains"?: string | null,"org_id"?: string,"ref_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "camera_group_rules_group_id_org_id_fkey"
      columns: ["group_id","org_id"]
isOneToOne: false
      referencedRelation: "camera_groups"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"camera_groups": {
                  Row: {
                    "created_at": string,"created_by": string | null,"id": string,"name": string,"org_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"id"?: string,"name": string,"org_id": string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"id"?: string,"name"?: string,"org_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "camera_groups_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"cameras": {
                  Row: {
                    "archived_at": string | null,"archived_was_active": boolean | null,"camera_ip": string | null,"channel": number,"created_at": string,"id": string,"is_active": boolean,"location_id": string,"name": string,"org_id": string,"recorder_id": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "archived_at"?: string | null,"archived_was_active"?: boolean | null,"camera_ip"?: string | null,"channel": number,"created_at"?: string,"id"?: string,"is_active"?: boolean,"location_id": string,"name": string,"org_id": string,"recorder_id"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "archived_at"?: string | null,"archived_was_active"?: boolean | null,"camera_ip"?: string | null,"channel"?: number,"created_at"?: string,"id"?: string,"is_active"?: boolean,"location_id"?: string,"name"?: string,"org_id"?: string,"recorder_id"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "cameras_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "cameras_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "cameras_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "cameras_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "cameras_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_endpoints"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "cameras_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_status"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "cameras_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorders"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"capabilities": {
                  Row: {
                    "area": string,"description": string,"key": string,"requires_mfa": boolean,"risk": string,"scope_kinds": (string)[]
                  }
                  ComputedFields: never
                  Insert: {
                    "area": string,"description": string,"key": string,"requires_mfa": boolean,"risk": string,"scope_kinds": (string)[]
                  }
                  Update: {
                    "area"?: string,"description"?: string,"key"?: string,"requires_mfa"?: boolean,"risk"?: string,"scope_kinds"?: (string)[]
                  }
                  Relationships: [
                    
                  ]
                },"check_state": {
                  Row: {
                    "applied_fencing_token": number | null,"applied_lease": string | null,"consecutive_failures": number,"created_at": string,"down_since": string | null,"error": string | null,"first_failure_at": string | null,"id": string,"last_checked_at": string | null,"last_up_at": string | null,"method": string | null,"org_id": string,"status": string,"target_id": string,"target_type": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "applied_fencing_token"?: number | null,"applied_lease"?: string | null,"consecutive_failures"?: number,"created_at"?: string,"down_since"?: string | null,"error"?: string | null,"first_failure_at"?: string | null,"id"?: string,"last_checked_at"?: string | null,"last_up_at"?: string | null,"method"?: string | null,"org_id": string,"status"?: string,"target_id": string,"target_type": string,"updated_at"?: string
                  }
                  Update: {
                    "applied_fencing_token"?: number | null,"applied_lease"?: string | null,"consecutive_failures"?: number,"created_at"?: string,"down_since"?: string | null,"error"?: string | null,"first_failure_at"?: string | null,"id"?: string,"last_checked_at"?: string | null,"last_up_at"?: string | null,"method"?: string | null,"org_id"?: string,"status"?: string,"target_id"?: string,"target_type"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "check_state_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"clusters": {
                  Row: {
                    "archived_at": string | null,"code": string,"created_at": string,"id": string,"name": string,"org_id": string,"region_id": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "archived_at"?: string | null,"code": string,"created_at"?: string,"id"?: string,"name": string,"org_id": string,"region_id"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "archived_at"?: string | null,"code"?: string,"created_at"?: string,"id"?: string,"name"?: string,"org_id"?: string,"region_id"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "clusters_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "clusters_region_fk"
      columns: ["region_id","org_id"]
isOneToOne: false
      referencedRelation: "regions"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"device_capabilities": {
                  Row: {
                    "adapter_state": string,"created_at": string,"firmware_max": string | null,"firmware_min": string | null,"id": string,"management_mode": string,"model": string,"notes": string | null,"operation": string,"source_ref": string,"support": string,"vendor": string,"verified_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "adapter_state"?: string,"created_at"?: string,"firmware_max"?: string | null,"firmware_min"?: string | null,"id"?: string,"management_mode": string,"model": string,"notes"?: string | null,"operation": string,"source_ref": string,"support": string,"vendor": string,"verified_at"?: string | null
                  }
                  Update: {
                    "adapter_state"?: string,"created_at"?: string,"firmware_max"?: string | null,"firmware_min"?: string | null,"id"?: string,"management_mode"?: string,"model"?: string,"notes"?: string | null,"operation"?: string,"source_ref"?: string,"support"?: string,"vendor"?: string,"verified_at"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"discovery_findings": {
                  Row: {
                    "because": string | null,"camera_id": string,"channel": number | null,"found_at": string,"found_by": string | null,"id": string,"kind": string,"location_id": string,"note": string | null,"org_id": string,"other_camera_id": string | null,"recorder_id": string,"reported_name": string | null,"resolution": string | null,"resolved_at": string | null,"resolved_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "because"?: string | null,"camera_id": string,"channel"?: number | null,"found_at"?: string,"found_by"?: string | null,"id"?: string,"kind": string,"location_id": string,"note"?: string | null,"org_id": string,"other_camera_id"?: string | null,"recorder_id": string,"reported_name"?: string | null,"resolution"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null
                  }
                  Update: {
                    "because"?: string | null,"camera_id"?: string,"channel"?: number | null,"found_at"?: string,"found_by"?: string | null,"id"?: string,"kind"?: string,"location_id"?: string,"note"?: string | null,"org_id"?: string,"other_camera_id"?: string | null,"recorder_id"?: string,"reported_name"?: string | null,"resolution"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "discovery_findings_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"endpoint_checkins": {
                  Row: {
                    "agent_version": string | null,"credential_generation": number,"endpoint_id": string,"id": string,"journal_id": string,"org_id": string,"received_at": string,"seq": number,"telemetry_kind": string | null,"telemetry_outcome": string,"telemetry_sha256": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "agent_version"?: string | null,"credential_generation": number,"endpoint_id": string,"id"?: string,"journal_id": string,"org_id": string,"received_at"?: string,"seq": number,"telemetry_kind"?: string | null,"telemetry_outcome": string,"telemetry_sha256"?: string | null
                  }
                  Update: {
                    "agent_version"?: string | null,"credential_generation"?: number,"endpoint_id"?: string,"id"?: string,"journal_id"?: string,"org_id"?: string,"received_at"?: string,"seq"?: number,"telemetry_kind"?: string | null,"telemetry_outcome"?: string,"telemetry_sha256"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "endpoint_checkins_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "endpoint_checkins_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"endpoint_credentials": {
                  Row: {
                    "confirmed_at": string | null,"created_at": string,"endpoint_id": string,"generation": number,"grace_until": string | null,"id": string,"org_id": string,"retired_at": string | null,"revoke_reason": string | null,"revoked_at": string | null,"revoked_presented_at": string | null,"revoked_presented_count": number,"secret_hash": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "confirmed_at"?: string | null,"created_at"?: string,"endpoint_id": string,"generation": number,"grace_until"?: string | null,"id"?: string,"org_id": string,"retired_at"?: string | null,"revoke_reason"?: string | null,"revoked_at"?: string | null,"revoked_presented_at"?: string | null,"revoked_presented_count"?: number,"secret_hash": string,"status": string
                  }
                  Update: {
                    "confirmed_at"?: string | null,"created_at"?: string,"endpoint_id"?: string,"generation"?: number,"grace_until"?: string | null,"id"?: string,"org_id"?: string,"retired_at"?: string | null,"revoke_reason"?: string | null,"revoked_at"?: string | null,"revoked_presented_at"?: string | null,"revoked_presented_count"?: number,"secret_hash"?: string,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "endpoint_credentials_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "endpoint_credentials_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"endpoint_enrolment_tokens": {
                  Row: {
                    "created_at": string,"created_by": string,"expires_at": string,"id": string,"label": string | null,"location_id": string | null,"org_id": string,"revoked_at": string | null,"revoked_by": string | null,"token_hash": string,"used_at": string | null,"used_by_endpoint": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by": string,"expires_at": string,"id"?: string,"label"?: string | null,"location_id"?: string | null,"org_id": string,"revoked_at"?: string | null,"revoked_by"?: string | null,"token_hash": string,"used_at"?: string | null,"used_by_endpoint"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string,"expires_at"?: string,"id"?: string,"label"?: string | null,"location_id"?: string | null,"org_id"?: string,"revoked_at"?: string | null,"revoked_by"?: string | null,"token_hash"?: string,"used_at"?: string | null,"used_by_endpoint"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "endpoint_enrolment_tokens_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "endpoint_enrolment_tokens_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "endpoint_enrolment_tokens_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "endpoint_enrolment_tokens_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"endpoint_telemetry": {
                  Row: {
                    "collected_at": string,"doc_sha256": string,"document": NonNullable<Json>,"endpoint_id": string,"id": string,"kind": string,"org_id": string,"received_at": string,"size_bytes": number
                  }
                  ComputedFields: never
                  Insert: {
                    "collected_at": string,"doc_sha256": string,"document": NonNullable<Json>,"endpoint_id": string,"id"?: string,"kind": string,"org_id": string,"received_at"?: string,"size_bytes": number
                  }
                  Update: {
                    "collected_at"?: string,"doc_sha256"?: string,"document"?: NonNullable<Json>,"endpoint_id"?: string,"id"?: string,"kind"?: string,"org_id"?: string,"received_at"?: string,"size_bytes"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "endpoint_telemetry_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "endpoint_telemetry_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"endpoints": {
                  Row: {
                    "agent_version": string | null,"asset_id": string,"checkin_count": number,"computer_name": string | null,"credential_generation": number,"credential_rotated_at": string | null,"enrolled_at": string,"enrolment_token_id": string | null,"fleet_ready_at": string | null,"form_factor": string,"inventory_requested_at": string | null,"last_checkin_at": string | null,"last_inventory_at": string | null,"last_telemetry_at": string | null,"latest": NonNullable<Json>,"latest_collected_at": string | null,"next_checkin_sec": number,"org_id": string,"os_build": string | null,"os_caption": string | null,"os_family": string,"revoke_reason": string | null,"revoked_at": string | null,"revoked_by": string | null,"rotation_requested_at": string | null,"state": string
                  }
                  ComputedFields: never
                  Insert: {
                    "agent_version"?: string | null,"asset_id": string,"checkin_count"?: number,"computer_name"?: string | null,"credential_generation"?: number,"credential_rotated_at"?: string | null,"enrolled_at"?: string,"enrolment_token_id"?: string | null,"fleet_ready_at"?: string | null,"form_factor"?: string,"inventory_requested_at"?: string | null,"last_checkin_at"?: string | null,"last_inventory_at"?: string | null,"last_telemetry_at"?: string | null,"latest"?: NonNullable<Json>,"latest_collected_at"?: string | null,"next_checkin_sec"?: number,"org_id": string,"os_build"?: string | null,"os_caption"?: string | null,"os_family"?: string,"revoke_reason"?: string | null,"revoked_at"?: string | null,"revoked_by"?: string | null,"rotation_requested_at"?: string | null,"state"?: string
                  }
                  Update: {
                    "agent_version"?: string | null,"asset_id"?: string,"checkin_count"?: number,"computer_name"?: string | null,"credential_generation"?: number,"credential_rotated_at"?: string | null,"enrolled_at"?: string,"enrolment_token_id"?: string | null,"fleet_ready_at"?: string | null,"form_factor"?: string,"inventory_requested_at"?: string | null,"last_checkin_at"?: string | null,"last_inventory_at"?: string | null,"last_telemetry_at"?: string | null,"latest"?: NonNullable<Json>,"latest_collected_at"?: string | null,"next_checkin_sec"?: number,"org_id"?: string,"os_build"?: string | null,"os_caption"?: string | null,"os_family"?: string,"revoke_reason"?: string | null,"revoked_at"?: string | null,"revoked_by"?: string | null,"rotation_requested_at"?: string | null,"state"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "endpoints_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "endpoints_enrolment_token_id_fkey"
      columns: ["enrolment_token_id"]
isOneToOne: false
      referencedRelation: "endpoint_enrolment_tokens"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "endpoints_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_agent_reports": {
                  Row: {
                    "body": NonNullable<Json>,"command_id": string | null,"endpoint_id": string,"id": string,"job_id": string,"kind": string,"ns": string,"org_id": string,"outcome": string | null,"processed_at": string | null,"received_at": string,"report_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "body": NonNullable<Json>,"command_id"?: string | null,"endpoint_id": string,"id"?: string,"job_id": string,"kind": string,"ns": string,"org_id": string,"outcome"?: string | null,"processed_at"?: string | null,"received_at"?: string,"report_id": string
                  }
                  Update: {
                    "body"?: NonNullable<Json>,"command_id"?: string | null,"endpoint_id"?: string,"id"?: string,"job_id"?: string,"kind"?: string,"ns"?: string,"org_id"?: string,"outcome"?: string | null,"processed_at"?: string | null,"received_at"?: string,"report_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_agent_reports_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "fleet_agent_reports_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_agent_reports_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_approvals": {
                  Row: {
                    "aal2": boolean,"acknowledged_impact": boolean,"approver": string,"at": string,"decision": string,"id": string,"note": string | null,"ns": string,"org_id": string,"payload_hash": string,"revision": number,"rollout_id": string,"signed_in_at": string | null,"subject": string
                  }
                  ComputedFields: never
                  Insert: {
                    "aal2": boolean,"acknowledged_impact": boolean,"approver": string,"at"?: string,"decision": string,"id"?: string,"note"?: string | null,"ns": string,"org_id": string,"payload_hash": string,"revision": number,"rollout_id": string,"signed_in_at"?: string | null,"subject": string
                  }
                  Update: {
                    "aal2"?: boolean,"acknowledged_impact"?: boolean,"approver"?: string,"at"?: string,"decision"?: string,"id"?: string,"note"?: string | null,"ns"?: string,"org_id"?: string,"payload_hash"?: string,"revision"?: number,"rollout_id"?: string,"signed_in_at"?: string | null,"subject"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_approvals_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_approvals_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_artifact_blobs": {
                  Row: {
                    "artifact_id": string,"bytes": string,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "artifact_id": string,"bytes": string,"org_id": string
                  }
                  Update: {
                    "artifact_id"?: string,"bytes"?: string,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_artifact_blobs_artifact_id_fkey"
      columns: ["artifact_id"]
isOneToOne: true
      referencedRelation: "fleet_artifacts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "fleet_artifact_blobs_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_artifacts": {
                  Row: {
                    "action": string,"archived_at": string | null,"archived_by": string | null,"created_at": string,"created_by": string,"definition": NonNullable<Json>,"definition_sha256": string,"description": string | null,"family_id": string,"file_name": string | null,"id": string,"name": string,"org_id": string,"package_type": string,"review_note": string | null,"reviewed_at": string | null,"reviewed_by": string | null,"risk": string,"rollback_family_id": string | null,"sha256": string,"size_bytes": number,"status": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"archived_at"?: string | null,"archived_by"?: string | null,"created_at"?: string,"created_by": string,"definition": NonNullable<Json>,"definition_sha256": string,"description"?: string | null,"family_id": string,"file_name"?: string | null,"id"?: string,"name": string,"org_id": string,"package_type": string,"review_note"?: string | null,"reviewed_at"?: string | null,"reviewed_by"?: string | null,"risk": string,"rollback_family_id"?: string | null,"sha256": string,"size_bytes": number,"status"?: string,"version": number
                  }
                  Update: {
                    "action"?: string,"archived_at"?: string | null,"archived_by"?: string | null,"created_at"?: string,"created_by"?: string,"definition"?: NonNullable<Json>,"definition_sha256"?: string,"description"?: string | null,"family_id"?: string,"file_name"?: string | null,"id"?: string,"name"?: string,"org_id"?: string,"package_type"?: string,"review_note"?: string | null,"reviewed_at"?: string | null,"reviewed_by"?: string | null,"risk"?: string,"rollback_family_id"?: string | null,"sha256"?: string,"size_bytes"?: number,"status"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_artifacts_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_commands": {
                  Row: {
                    "artifact_sha256": string,"attempt": number,"counter": number,"created_at": string,"delivered_at": string | null,"delivery_count": number,"endpoint_id": string,"envelope": string,"envelope_sha256": string,"id": string,"job_id": string,"key_id": string,"lease_token": string,"not_after": string,"ns": string,"org_id": string,"reported_at": string | null,"rollout_id": string,"signature": string
                  }
                  ComputedFields: never
                  Insert: {
                    "artifact_sha256": string,"attempt": number,"counter": number,"created_at"?: string,"delivered_at"?: string | null,"delivery_count"?: number,"endpoint_id": string,"envelope": string,"envelope_sha256": string,"id": string,"job_id": string,"key_id": string,"lease_token": string,"not_after": string,"ns": string,"org_id": string,"reported_at"?: string | null,"rollout_id": string,"signature": string
                  }
                  Update: {
                    "artifact_sha256"?: string,"attempt"?: number,"counter"?: number,"created_at"?: string,"delivered_at"?: string | null,"delivery_count"?: number,"endpoint_id"?: string,"envelope"?: string,"envelope_sha256"?: string,"id"?: string,"job_id"?: string,"key_id"?: string,"lease_token"?: string,"not_after"?: string,"ns"?: string,"org_id"?: string,"reported_at"?: string | null,"rollout_id"?: string,"signature"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_commands_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "fleet_commands_key_fk"
      columns: ["org_id","key_id"]
isOneToOne: false
      referencedRelation: "fleet_signing_keys"
      referencedColumns: ["org_id","key_id"]
    },{
      foreignKeyName: "fleet_commands_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_commands_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_device_counters": {
                  Row: {
                    "counter": number,"endpoint_id": string,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "counter": number,"endpoint_id": string,"org_id": string
                  }
                  Update: {
                    "counter"?: number,"endpoint_id"?: string,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_device_counters_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: true
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "fleet_device_counters_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_engine_leases": {
                  Row: {
                    "holder": string,"name": string,"ns": string,"token": number,"until_ms": number
                  }
                  ComputedFields: never
                  Insert: {
                    "holder": string,"name": string,"ns": string,"token": number,"until_ms": number
                  }
                  Update: {
                    "holder"?: string,"name"?: string,"ns"?: string,"token"?: number,"until_ms"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_engine_leases_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    }
                  ]
                },"fleet_events": {
                  Row: {
                    "created_at": string,"job_id": string | null,"ns": string,"org_id": string,"record": NonNullable<Json>,"rollout_id": string,"seq": number,"target_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"job_id"?: string | null,"ns": string,"org_id": string,"record": NonNullable<Json>,"rollout_id": string,"seq": number,"target_id"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"job_id"?: string | null,"ns"?: string,"org_id"?: string,"record"?: NonNullable<Json>,"rollout_id"?: string,"seq"?: number,"target_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_events_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_events_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_jobs": {
                  Row: {
                    "id": string,"location_id": string,"ns": string,"ord": number,"org_id": string,"record": NonNullable<Json>,"rollout_id": string,"rollout_seq": number,"state": string,"target_id": string,"updated_at": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "id": string,"location_id": string,"ns": string,"ord": number,"org_id": string,"record": NonNullable<Json>,"rollout_id": string,"rollout_seq": number,"state": string,"target_id": string,"updated_at"?: string,"version": number
                  }
                  Update: {
                    "id"?: string,"location_id"?: string,"ns"?: string,"ord"?: number,"org_id"?: string,"record"?: NonNullable<Json>,"rollout_id"?: string,"rollout_seq"?: number,"state"?: string,"target_id"?: string,"updated_at"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_jobs_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_jobs_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_requests": {
                  Row: {
                    "closed_at": string | null,"created_at": string,"delivered_at": string | null,"endpoint_id": string,"id": string,"idempotency_key": string,"job_id": string,"kind": string,"ns": string,"org_id": string,"status": string,"token": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "closed_at"?: string | null,"created_at"?: string,"delivered_at"?: string | null,"endpoint_id": string,"id"?: string,"idempotency_key": string,"job_id": string,"kind": string,"ns": string,"org_id": string,"status"?: string,"token"?: string | null
                  }
                  Update: {
                    "closed_at"?: string | null,"created_at"?: string,"delivered_at"?: string | null,"endpoint_id"?: string,"id"?: string,"idempotency_key"?: string,"job_id"?: string,"kind"?: string,"ns"?: string,"org_id"?: string,"status"?: string,"token"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_requests_endpoint_id_fkey"
      columns: ["endpoint_id"]
isOneToOne: false
      referencedRelation: "endpoints"
      referencedColumns: ["asset_id"]
    },{
      foreignKeyName: "fleet_requests_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_requests_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_rollout_authors": {
                  Row: {
                    "author": string,"ns": string,"org_id": string,"rollout_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "author": string,"ns": string,"org_id": string,"rollout_id": string
                  }
                  Update: {
                    "author"?: string,"ns"?: string,"org_id"?: string,"rollout_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_rollout_authors_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_rollout_authors_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_rollout_claims": {
                  Row: {
                    "aal2": boolean,"at": string,"author": string,"ns": string,"org_id": string,"rollout_id": string,"subject": string
                  }
                  ComputedFields: never
                  Insert: {
                    "aal2": boolean,"at"?: string,"author": string,"ns": string,"org_id": string,"rollout_id": string,"subject": string
                  }
                  Update: {
                    "aal2"?: boolean,"at"?: string,"author"?: string,"ns"?: string,"org_id"?: string,"rollout_id"?: string,"subject"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_rollout_claims_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_rollout_claims_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_rollouts": {
                  Row: {
                    "created_at": string,"id": string,"ns": string,"org_id": string,"payload_hash": string,"record": NonNullable<Json>,"seq": number,"state": string,"updated_at": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id": string,"ns": string,"org_id": string,"payload_hash": string,"record": NonNullable<Json>,"seq": number,"state": string,"updated_at"?: string,"version": number
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"ns"?: string,"org_id"?: string,"payload_hash"?: string,"record"?: NonNullable<Json>,"seq"?: number,"state"?: string,"updated_at"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_rollouts_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    },{
      foreignKeyName: "fleet_rollouts_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_settings": {
                  Row: {
                    "online_window_sec": number,"org_id": string,"policy_version": number,"updated_at": string,"updated_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "online_window_sec"?: number,"org_id": string,"policy_version"?: number,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Update: {
                    "online_window_sec"?: number,"org_id"?: string,"policy_version"?: number,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_settings_org_id_fkey"
      columns: ["org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_signing_keys": {
                  Row: {
                    "confirmed_at": string | null,"confirmed_by": string | null,"created_at": string,"generation": number,"key_id": string,"not_after": string | null,"org_id": string,"proposed_old_not_after": string | null,"public_x": string,"public_y": string,"revocation_message": Json | null,"revoked_at": string | null,"rotation_message": Json | null,"status": string,"withdrawn_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "confirmed_at"?: string | null,"confirmed_by"?: string | null,"created_at"?: string,"generation": number,"key_id": string,"not_after"?: string | null,"org_id": string,"proposed_old_not_after"?: string | null,"public_x": string,"public_y": string,"revocation_message"?: Json | null,"revoked_at"?: string | null,"rotation_message"?: Json | null,"status": string,"withdrawn_at"?: string | null
                  }
                  Update: {
                    "confirmed_at"?: string | null,"confirmed_by"?: string | null,"created_at"?: string,"generation"?: number,"key_id"?: string,"not_after"?: string | null,"org_id"?: string,"proposed_old_not_after"?: string | null,"public_x"?: string,"public_y"?: string,"revocation_message"?: Json | null,"revoked_at"?: string | null,"rotation_message"?: Json | null,"status"?: string,"withdrawn_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_signing_keys_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_slots": {
                  Row: {
                    "key": string,"ns": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "key": string,"ns": string,"version": number
                  }
                  Update: {
                    "key"?: string,"ns"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_slots_ns_fkey"
      columns: ["ns"]
isOneToOne: false
      referencedRelation: "fleet_store_ns"
      referencedColumns: ["ns"]
    }
                  ]
                },"fleet_store_ns": {
                  Row: {
                    "event_seq": number,"ns": string,"org_id": string,"rollout_seq": number
                  }
                  ComputedFields: never
                  Insert: {
                    "event_seq"?: number,"ns": string,"org_id": string,"rollout_seq"?: number
                  }
                  Update: {
                    "event_seq"?: number,"ns"?: string,"org_id"?: string,"rollout_seq"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_store_ns_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"fleet_upload_tickets": {
                  Row: {
                    "aal2": boolean,"action": string,"author": string,"created_at": string,"expires_at": string,"id": string,"org_id": string,"sha256": string,"used_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "aal2": boolean,"action": string,"author": string,"created_at"?: string,"expires_at": string,"id"?: string,"org_id": string,"sha256": string,"used_at"?: string | null
                  }
                  Update: {
                    "aal2"?: boolean,"action"?: string,"author"?: string,"created_at"?: string,"expires_at"?: string,"id"?: string,"org_id"?: string,"sha256"?: string,"used_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fleet_upload_tickets_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"housekeeping_runs": {
                  Row: {
                    "db_role": string,"last_removed": number,"last_run_at": string,"runs": number,"task": string
                  }
                  ComputedFields: never
                  Insert: {
                    "db_role": string,"last_removed": number,"last_run_at": string,"runs"?: number,"task": string
                  }
                  Update: {
                    "db_role"?: string,"last_removed"?: number,"last_run_at"?: string,"runs"?: number,"task"?: string
                  }
                  Relationships: [
                    
                  ]
                },"inventory_migration_report": {
                  Row: {
                    "detail": NonNullable<Json>,"id": string,"kind": string,"location_id": string | null,"org_id": string,"recorder_id": string | null,"run_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "detail"?: NonNullable<Json>,"id"?: string,"kind": string,"location_id"?: string | null,"org_id": string,"recorder_id"?: string | null,"run_at"?: string
                  }
                  Update: {
                    "detail"?: NonNullable<Json>,"id"?: string,"kind"?: string,"location_id"?: string | null,"org_id"?: string,"recorder_id"?: string | null,"run_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "inventory_migration_report_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"locations": {
                  Row: {
                    "address": string | null,"archived_at": string | null,"archived_was_active": boolean | null,"city": string | null,"cluster_id": string | null,"code": string,"created_at": string,"id": string,"is_active": boolean,"kind": string,"name": string,"org_id": string,"parent_location_id": string | null,"state": string | null,"updated_at": string,"uplink_asset_id": string | null,"zone": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "address"?: string | null,"archived_at"?: string | null,"archived_was_active"?: boolean | null,"city"?: string | null,"cluster_id"?: string | null,"code": string,"created_at"?: string,"id"?: string,"is_active"?: boolean,"kind"?: string,"name": string,"org_id": string,"parent_location_id"?: string | null,"state"?: string | null,"updated_at"?: string,"uplink_asset_id"?: string | null,"zone"?: string | null
                  }
                  Update: {
                    "address"?: string | null,"archived_at"?: string | null,"archived_was_active"?: boolean | null,"city"?: string | null,"cluster_id"?: string | null,"code"?: string,"created_at"?: string,"id"?: string,"is_active"?: boolean,"kind"?: string,"name"?: string,"org_id"?: string,"parent_location_id"?: string | null,"state"?: string | null,"updated_at"?: string,"uplink_asset_id"?: string | null,"zone"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "locations_cluster_fk"
      columns: ["cluster_id","org_id"]
isOneToOne: false
      referencedRelation: "clusters"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "locations_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "locations_parent_fk"
      columns: ["parent_location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "locations_parent_fk"
      columns: ["parent_location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "locations_parent_fk"
      columns: ["parent_location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "locations_uplink_fk"
      columns: ["uplink_asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"media_sessions": {
                  Row: {
                    "aal2": boolean,"asset_id": string | null,"camera_id": string | null,"capability": string,"client_id": string | null,"closed_at": string | null,"connect_by": string,"created_at": string,"expires_at": string,"fast_media_sec": number | null,"id": string,"kind": string,"last_validated_at": string | null,"location_id": string | null,"open_count": number,"opened_at": string | null,"org_id": string,"recorder_id": string | null,"revoke_reason": string | null,"revoked_at": string | null,"stream": string | null,"stream_cap": number | null,"user_id": string,"media_session_fast_charge": number | null,"media_session_problem": string | null
                  }
                  ComputedFields: "media_session_fast_charge" | "media_session_problem"
                  Insert: {
                    "aal2"?: boolean,"asset_id"?: string | null,"camera_id"?: string | null,"capability": string,"client_id"?: string | null,"closed_at"?: string | null,"connect_by": string,"created_at"?: string,"expires_at": string,"fast_media_sec"?: number | null,"id"?: string,"kind": string,"last_validated_at"?: string | null,"location_id"?: string | null,"open_count"?: number,"opened_at"?: string | null,"org_id": string,"recorder_id"?: string | null,"revoke_reason"?: string | null,"revoked_at"?: string | null,"stream"?: string | null,"stream_cap"?: number | null,"user_id": string
                  }
                  Update: {
                    "aal2"?: boolean,"asset_id"?: string | null,"camera_id"?: string | null,"capability"?: string,"client_id"?: string | null,"closed_at"?: string | null,"connect_by"?: string,"created_at"?: string,"expires_at"?: string,"fast_media_sec"?: number | null,"id"?: string,"kind"?: string,"last_validated_at"?: string | null,"location_id"?: string | null,"open_count"?: number,"opened_at"?: string | null,"org_id"?: string,"recorder_id"?: string | null,"revoke_reason"?: string | null,"revoked_at"?: string | null,"stream"?: string | null,"stream_cap"?: number | null,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_sessions_capability_fkey"
      columns: ["capability"]
isOneToOne: false
      referencedRelation: "capabilities"
      referencedColumns: ["key"]
    },{
      foreignKeyName: "media_sessions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_sessions_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"mfa_code_failures": {
                  Row: {
                    "failures": number,"last_failed_at": string | null,"lock_recorded": boolean,"locked_for_good": boolean,"locked_until": string | null,"lockouts": number,"org_id": string,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "failures"?: number,"last_failed_at"?: string | null,"lock_recorded"?: boolean,"locked_for_good"?: boolean,"locked_until"?: string | null,"lockouts"?: number,"org_id": string,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "failures"?: number,"last_failed_at"?: string | null,"lock_recorded"?: boolean,"locked_for_good"?: boolean,"locked_until"?: string | null,"lockouts"?: number,"org_id"?: string,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "mfa_code_failures_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "mfa_code_failures_user_id_fkey"
      columns: ["user_id"]
isOneToOne: true
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"mfa_used_codes": {
                  Row: {
                    "code_hash": string,"used_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "code_hash": string,"used_at"?: string,"user_id": string
                  }
                  Update: {
                    "code_hash"?: string,"used_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"mon_check_state": {
                  Row: {
                    "asset_id": string,"backoff": number,"check_id": string,"consecutive_fail": number,"consecutive_ok": number,"evidence_at": string | null,"last_detail": string | null,"last_outcome": string | null,"last_run_at": string | null,"next_due_at": string,"org_id": string,"reason": string,"state": string,"state_since": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id": string,"backoff"?: number,"check_id": string,"consecutive_fail"?: number,"consecutive_ok"?: number,"evidence_at"?: string | null,"last_detail"?: string | null,"last_outcome"?: string | null,"last_run_at"?: string | null,"next_due_at"?: string,"org_id": string,"reason"?: string,"state"?: string,"state_since"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "asset_id"?: string,"backoff"?: number,"check_id"?: string,"consecutive_fail"?: number,"consecutive_ok"?: number,"evidence_at"?: string | null,"last_detail"?: string | null,"last_outcome"?: string | null,"last_run_at"?: string | null,"next_due_at"?: string,"org_id"?: string,"reason"?: string,"state"?: string,"state_since"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_check_state_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "mon_check_state_check_id_fkey"
      columns: ["check_id"]
isOneToOne: true
      referencedRelation: "mon_checks"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "mon_check_state_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_checks": {
                  Row: {
                    "asset_id": string,"close_after": number,"created_at": string,"created_by": string | null,"enabled": boolean,"freshness_sec": number,"id": string,"interval_sec": number,"kind": string,"open_after": number,"org_id": string,"params": NonNullable<Json>,"timeout_ms": number,"updated_at": string,"updated_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id": string,"close_after": number,"created_at"?: string,"created_by"?: string | null,"enabled"?: boolean,"freshness_sec": number,"id"?: string,"interval_sec": number,"kind": string,"open_after": number,"org_id": string,"params"?: NonNullable<Json>,"timeout_ms": number,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Update: {
                    "asset_id"?: string,"close_after"?: number,"created_at"?: string,"created_by"?: string | null,"enabled"?: boolean,"freshness_sec"?: number,"id"?: string,"interval_sec"?: number,"kind"?: string,"open_after"?: number,"org_id"?: string,"params"?: NonNullable<Json>,"timeout_ms"?: number,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_checks_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "mon_checks_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_device_state": {
                  Row: {
                    "asset_id": string,"attached_root": string | null,"cause": string,"checks": NonNullable<Json>,"display": string,"evaluated_at": string,"evidence_at": string | null,"fail_since": string | null,"fresh_until": string | null,"grace_until": string | null,"held_since": string | null,"last_fail_at": string | null,"location_id": string | null,"maintenance_window_id": string | null,"org_id": string,"period_state": string,"reason": string,"root_since": string | null,"state": string,"state_since": string,"suppressed_by": string | null,"suppressed_via": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id": string,"attached_root"?: string | null,"cause": string,"checks"?: NonNullable<Json>,"display": string,"evaluated_at"?: string,"evidence_at"?: string | null,"fail_since"?: string | null,"fresh_until"?: string | null,"grace_until"?: string | null,"held_since"?: string | null,"last_fail_at"?: string | null,"location_id"?: string | null,"maintenance_window_id"?: string | null,"org_id": string,"period_state": string,"reason": string,"root_since"?: string | null,"state": string,"state_since"?: string,"suppressed_by"?: string | null,"suppressed_via"?: string | null
                  }
                  Update: {
                    "asset_id"?: string,"attached_root"?: string | null,"cause"?: string,"checks"?: NonNullable<Json>,"display"?: string,"evaluated_at"?: string,"evidence_at"?: string | null,"fail_since"?: string | null,"fresh_until"?: string | null,"grace_until"?: string | null,"held_since"?: string | null,"last_fail_at"?: string | null,"location_id"?: string | null,"maintenance_window_id"?: string | null,"org_id"?: string,"period_state"?: string,"reason"?: string,"root_since"?: string | null,"state"?: string,"state_since"?: string,"suppressed_by"?: string | null,"suppressed_via"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_device_state_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "mon_device_state_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_eval": {
                  Row: {
                    "counts": NonNullable<Json>,"fencing_token": number | null,"last_evaluated_at": string,"lease_name": string | null,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "counts"?: NonNullable<Json>,"fencing_token"?: number | null,"last_evaluated_at": string,"lease_name"?: string | null,"org_id": string
                  }
                  Update: {
                    "counts"?: NonNullable<Json>,"fencing_token"?: number | null,"last_evaluated_at"?: string,"lease_name"?: string | null,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_eval_org_id_fkey"
      columns: ["org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_eval_gaps": {
                  Row: {
                    "gap_from": string,"gap_to": string,"id": string,"org_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "gap_from": string,"gap_to": string,"id"?: string,"org_id": string
                  }
                  Update: {
                    "gap_from"?: string,"gap_to"?: string,"id"?: string,"org_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_eval_gaps_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_incidents": {
                  Row: {
                    "affected_count": number,"affected_sample": NonNullable<Json>,"alert": string,"alerted_at": string | null,"camera_count": number,"cause": string,"close_reason": string | null,"closed_at": string | null,"held_window_id": string | null,"id": string,"location_id": string | null,"merged_into": string | null,"not_back_count": number,"not_back_since": string | null,"notify_seq": number,"opened_at": string,"org_id": string,"released_at": string | null,"root_asset_id": string,"status": string,"title": string,"update_seq": number,"updated_at": string,"window_ended_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "affected_count"?: number,"affected_sample"?: NonNullable<Json>,"alert": string,"alerted_at"?: string | null,"camera_count"?: number,"cause": string,"close_reason"?: string | null,"closed_at"?: string | null,"held_window_id"?: string | null,"id"?: string,"location_id"?: string | null,"merged_into"?: string | null,"not_back_count"?: number,"not_back_since"?: string | null,"notify_seq"?: number,"opened_at"?: string,"org_id": string,"released_at"?: string | null,"root_asset_id": string,"status"?: string,"title": string,"update_seq"?: number,"updated_at"?: string,"window_ended_at"?: string | null
                  }
                  Update: {
                    "affected_count"?: number,"affected_sample"?: NonNullable<Json>,"alert"?: string,"alerted_at"?: string | null,"camera_count"?: number,"cause"?: string,"close_reason"?: string | null,"closed_at"?: string | null,"held_window_id"?: string | null,"id"?: string,"location_id"?: string | null,"merged_into"?: string | null,"not_back_count"?: number,"not_back_since"?: string | null,"notify_seq"?: number,"opened_at"?: string,"org_id"?: string,"released_at"?: string | null,"root_asset_id"?: string,"status"?: string,"title"?: string,"update_seq"?: number,"updated_at"?: string,"window_ended_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_incidents_asset_fk"
      columns: ["root_asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "mon_incidents_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_periods": {
                  Row: {
                    "asset_id": string,"ended_at": string | null,"id": string,"location_id": string | null,"org_id": string,"started_at": string,"state": string
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id": string,"ended_at"?: string | null,"id"?: string,"location_id"?: string | null,"org_id": string,"started_at": string,"state": string
                  }
                  Update: {
                    "asset_id"?: string,"ended_at"?: string | null,"id"?: string,"location_id"?: string | null,"org_id"?: string,"started_at"?: string,"state"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_periods_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "mon_periods_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_results": {
                  Row: {
                    "asset_id": string,"at": string,"check_id": string,"detail": string,"duration_ms": number,"id": string,"org_id": string,"outcome": string
                  }
                  ComputedFields: never
                  Insert: {
                    "asset_id": string,"at": string,"check_id": string,"detail": string,"duration_ms"?: number,"id"?: string,"org_id": string,"outcome": string
                  }
                  Update: {
                    "asset_id"?: string,"at"?: string,"check_id"?: string,"detail"?: string,"duration_ms"?: number,"id"?: string,"org_id"?: string,"outcome"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_results_asset_fk"
      columns: ["asset_id","org_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "mon_results_check_id_fkey"
      columns: ["check_id"]
isOneToOne: false
      referencedRelation: "mon_checks"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "mon_results_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"mon_windows": {
                  Row: {
                    "cancelled_at": string | null,"cancelled_by": string | null,"created_at": string,"created_by": string,"duration_minutes": number | null,"ends_at": string | null,"expires_at": string,"id": string,"include_dependants": boolean,"kind": string,"org_id": string,"reason": string,"scope_id": string,"scope_kind": string,"start_time": string | null,"starts_at": string | null,"timezone": string,"valid_from": string | null,"valid_until": string | null,"weekdays": (number)[] | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cancelled_at"?: string | null,"cancelled_by"?: string | null,"created_at"?: string,"created_by": string,"duration_minutes"?: number | null,"ends_at"?: string | null,"expires_at": string,"id"?: string,"include_dependants"?: boolean,"kind": string,"org_id": string,"reason": string,"scope_id": string,"scope_kind": string,"start_time"?: string | null,"starts_at"?: string | null,"timezone": string,"valid_from"?: string | null,"valid_until"?: string | null,"weekdays"?: (number)[] | null
                  }
                  Update: {
                    "cancelled_at"?: string | null,"cancelled_by"?: string | null,"created_at"?: string,"created_by"?: string,"duration_minutes"?: number | null,"ends_at"?: string | null,"expires_at"?: string,"id"?: string,"include_dependants"?: boolean,"kind"?: string,"org_id"?: string,"reason"?: string,"scope_id"?: string,"scope_kind"?: string,"start_time"?: string | null,"starts_at"?: string | null,"timezone"?: string,"valid_from"?: string | null,"valid_until"?: string | null,"weekdays"?: (number)[] | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "mon_windows_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"monitor_gaps": {
                  Row: {
                    "ended_at": string,"id": string,"started_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "ended_at": string,"id"?: string,"started_at": string
                  }
                  Update: {
                    "ended_at"?: string,"id"?: string,"started_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"network_definitions": {
                  Row: {
                    "created_at": string,"discovery_ranges": (unknown)[],"dns": (unknown)[],"gateway": unknown,"id": string,"location_id": string,"management_cidr": unknown,"management_vlan": number | null,"org_id": string,"sdwan_context": string | null,"updated_at": string,"vlan_map": NonNullable<Json>
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"discovery_ranges"?: (unknown)[],"dns"?: (unknown)[],"gateway"?: unknown,"id"?: string,"location_id": string,"management_cidr": unknown,"management_vlan"?: number | null,"org_id": string,"sdwan_context"?: string | null,"updated_at"?: string,"vlan_map"?: NonNullable<Json>
                  }
                  Update: {
                    "created_at"?: string,"discovery_ranges"?: (unknown)[],"dns"?: (unknown)[],"gateway"?: unknown,"id"?: string,"location_id"?: string,"management_cidr"?: unknown,"management_vlan"?: number | null,"org_id"?: string,"sdwan_context"?: string | null,"updated_at"?: string,"vlan_map"?: NonNullable<Json>
                  }
                  Relationships: [
                    {
      foreignKeyName: "network_definitions_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "network_definitions_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "network_definitions_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"nvr_login_state": {
                  Row: {
                    "attempt_path": string | null,"attempt_until": string | null,"ever_ok_at": string | null,"last_network_at": string | null,"last_ok_at": string | null,"last_refused_at": string | null,"last_refused_path": string | null,"last_video_at": string | null,"level": number,"org_id": string,"outcome": string | null,"recorder_id": string,"refusals": (string)[],"refused_until": string | null,"unexplained": (string)[],"unexplained_cameras": (string)[],"unexplained_hash": string | null,"updated_at": string,"version": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_path"?: string | null,"attempt_until"?: string | null,"ever_ok_at"?: string | null,"last_network_at"?: string | null,"last_ok_at"?: string | null,"last_refused_at"?: string | null,"last_refused_path"?: string | null,"last_video_at"?: string | null,"level"?: number,"org_id": string,"outcome"?: string | null,"recorder_id": string,"refusals"?: (string)[],"refused_until"?: string | null,"unexplained"?: (string)[],"unexplained_cameras"?: (string)[],"unexplained_hash"?: string | null,"updated_at"?: string,"version": string
                  }
                  Update: {
                    "attempt_path"?: string | null,"attempt_until"?: string | null,"ever_ok_at"?: string | null,"last_network_at"?: string | null,"last_ok_at"?: string | null,"last_refused_at"?: string | null,"last_refused_path"?: string | null,"last_video_at"?: string | null,"level"?: number,"org_id"?: string,"outcome"?: string | null,"recorder_id"?: string,"refusals"?: (string)[],"refused_until"?: string | null,"unexplained"?: (string)[],"unexplained_cameras"?: (string)[],"unexplained_hash"?: string | null,"updated_at"?: string,"version"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "nvr_login_state_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_endpoints"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "nvr_login_state_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorder_status"
      referencedColumns: ["recorder_id","org_id"]
    },{
      foreignKeyName: "nvr_login_state_recorder_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: false
      referencedRelation: "recorders"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"organizations": {
                  Row: {
                    "created_as_demo": boolean,"created_as_test": boolean,"created_at": string,"id": string,"is_owner": boolean,"name": string,"slug": string,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_as_demo"?: boolean,"created_as_test"?: boolean,"created_at"?: string,"id"?: string,"is_owner"?: boolean,"name": string,"slug": string,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "created_as_demo"?: boolean,"created_as_test"?: boolean,"created_at"?: string,"id"?: string,"is_owner"?: boolean,"name"?: string,"slug"?: string,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"outages": {
                  Row: {
                    "cause": string | null,"created_at": string,"ended_at": string | null,"id": string,"org_id": string,"started_at": string,"target_id": string,"target_type": string
                  }
                  ComputedFields: never
                  Insert: {
                    "cause"?: string | null,"created_at"?: string,"ended_at"?: string | null,"id"?: string,"org_id": string,"started_at": string,"target_id": string,"target_type": string
                  }
                  Update: {
                    "cause"?: string | null,"created_at"?: string,"ended_at"?: string | null,"id"?: string,"org_id"?: string,"started_at"?: string,"target_id"?: string,"target_type"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "outages_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"profiles": {
                  Row: {
                    "access_version": number,"created_at": string,"email": string,"full_name": string,"id": string,"is_active": boolean,"location_id": string | null,"must_reset_password": boolean,"org_id": string,"role": Database["public"]['Enums']["user_role"],"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "access_version"?: number,"created_at"?: string,"email": string,"full_name"?: string,"id": string,"is_active"?: boolean,"location_id"?: string | null,"must_reset_password"?: boolean,"org_id": string,"role"?: Database["public"]['Enums']["user_role"],"updated_at"?: string
                  }
                  Update: {
                    "access_version"?: number,"created_at"?: string,"email"?: string,"full_name"?: string,"id"?: string,"is_active"?: boolean,"location_id"?: string | null,"must_reset_password"?: boolean,"org_id"?: string,"role"?: Database["public"]['Enums']["user_role"],"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "profiles_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "profiles_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "profiles_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "profiles_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"rate_limit_hits": {
                  Row: {
                    "hits": number,"key": string,"last_hit_at": string,"window_sec": number,"window_start": string
                  }
                  ComputedFields: never
                  Insert: {
                    "hits"?: number,"key": string,"last_hit_at"?: string,"window_sec": number,"window_start": string
                  }
                  Update: {
                    "hits"?: number,"key"?: string,"last_hit_at"?: string,"window_sec"?: number,"window_start"?: string
                  }
                  Relationships: [
                    
                  ]
                },"recorders": {
                  Row: {
                    "clock_offset_sec": number | null,"clock_offset_source": string | null,"created_asset": boolean,"created_at": string,"expected_channels": number,"http_port": number,"id": string,"location_id": string,"migrated_from_location_id": string | null,"monitoring_disabled_at": string | null,"monitoring_disabled_by": string | null,"monitoring_disabled_reason": string | null,"monitoring_enabled": boolean,"org_id": string,"rtsp_port": number,"secret_id": string | null,"updated_at": string,"username": string | null,"vendor_capabilities": NonNullable<Json>
                  }
                  ComputedFields: never
                  Insert: {
                    "clock_offset_sec"?: number | null,"clock_offset_source"?: string | null,"created_asset"?: boolean,"created_at"?: string,"expected_channels"?: number,"http_port"?: number,"id": string,"location_id": string,"migrated_from_location_id"?: string | null,"monitoring_disabled_at"?: string | null,"monitoring_disabled_by"?: string | null,"monitoring_disabled_reason"?: string | null,"monitoring_enabled"?: boolean,"org_id": string,"rtsp_port"?: number,"secret_id"?: string | null,"updated_at"?: string,"username"?: string | null,"vendor_capabilities"?: NonNullable<Json>
                  }
                  Update: {
                    "clock_offset_sec"?: number | null,"clock_offset_source"?: string | null,"created_asset"?: boolean,"created_at"?: string,"expected_channels"?: number,"http_port"?: number,"id"?: string,"location_id"?: string,"migrated_from_location_id"?: string | null,"monitoring_disabled_at"?: string | null,"monitoring_disabled_by"?: string | null,"monitoring_disabled_reason"?: string | null,"monitoring_enabled"?: boolean,"org_id"?: string,"rtsp_port"?: number,"secret_id"?: string | null,"updated_at"?: string,"username"?: string | null,"vendor_capabilities"?: NonNullable<Json>
                  }
                  Relationships: [
                    {
      foreignKeyName: "recorders_asset_fk"
      columns: ["id","org_id"]
isOneToOne: true
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "recorders_asset_location_fk"
      columns: ["id","location_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","location_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"regions": {
                  Row: {
                    "archived_at": string | null,"code": string,"created_at": string,"id": string,"name": string,"org_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "archived_at"?: string | null,"code": string,"created_at"?: string,"id"?: string,"name": string,"org_id": string,"updated_at"?: string
                  }
                  Update: {
                    "archived_at"?: string | null,"code"?: string,"created_at"?: string,"id"?: string,"name"?: string,"org_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "regions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"security_settings": {
                  Row: {
                    "mfa_enforced": boolean,"mfa_off_at": string | null,"mfa_off_by": string | null,"mfa_off_reason": string | null,"note": string | null,"org_id": string,"service_role_credential_reads": boolean,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "mfa_enforced"?: boolean,"mfa_off_at"?: string | null,"mfa_off_by"?: string | null,"mfa_off_reason"?: string | null,"note"?: string | null,"org_id": string,"service_role_credential_reads"?: boolean,"updated_at"?: string
                  }
                  Update: {
                    "mfa_enforced"?: boolean,"mfa_off_at"?: string | null,"mfa_off_by"?: string | null,"mfa_off_reason"?: string | null,"note"?: string | null,"org_id"?: string,"service_role_credential_reads"?: boolean,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "security_settings_org_id_fkey"
      columns: ["org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"sign_in_attempts": {
                  Row: {
                    "failures": number,"key": string,"last_attempt_at": string | null,"window_start": string
                  }
                  ComputedFields: never
                  Insert: {
                    "failures"?: number,"key": string,"last_attempt_at"?: string | null,"window_start"?: string
                  }
                  Update: {
                    "failures"?: number,"key"?: string,"last_attempt_at"?: string | null,"window_start"?: string
                  }
                  Relationships: [
                    
                  ]
                },"test_fixture_switch": {
                  Row: {
                    "honoured": boolean,"id": boolean,"production": boolean
                  }
                  ComputedFields: never
                  Insert: {
                    "honoured"?: boolean,"id"?: boolean,"production"?: boolean
                  }
                  Update: {
                    "honoured"?: boolean,"id"?: boolean,"production"?: boolean
                  }
                  Relationships: [
                    
                  ]
                },"user_camera_access": {
                  Row: {
                    "camera_id": string,"org_id": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "camera_id": string,"org_id": string,"user_id": string
                  }
                  Update: {
                    "camera_id"?: string,"org_id"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_camera_access_camera_id_org_id_fkey"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "camera_endpoints"
      referencedColumns: ["camera_id","org_id"]
    },{
      foreignKeyName: "user_camera_access_camera_id_org_id_fkey"
      columns: ["camera_id","org_id"]
isOneToOne: false
      referencedRelation: "cameras"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "user_camera_access_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "user_camera_access_user_id_org_id_fkey"
      columns: ["user_id","org_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"user_store_access": {
                  Row: {
                    "org_id": string,"store_id": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "org_id": string,"store_id": string,"user_id": string
                  }
                  Update: {
                    "org_id"?: string,"store_id"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_store_access_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "user_store_access_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "user_store_access_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "user_store_access_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "user_store_access_user_id_org_id_fkey"
      columns: ["user_id","org_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"user_zone_access": {
                  Row: {
                    "org_id": string,"user_id": string,"zone": string
                  }
                  ComputedFields: never
                  Insert: {
                    "org_id": string,"user_id": string,"zone": string
                  }
                  Update: {
                    "org_id"?: string,"user_id"?: string,"zone"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_zone_access_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "user_zone_access_user_id_org_id_fkey"
      columns: ["user_id","org_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"vault_reads": {
                  Row: {
                    "actor_id": string | null,"at": string,"db_role": string,"id": string,"org_id": string,"outcome": string,"purpose": string,"recorder_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "actor_id"?: string | null,"at"?: string,"db_role": string,"id"?: string,"org_id": string,"outcome": string,"purpose": string,"recorder_id"?: string | null
                  }
                  Update: {
                    "actor_id"?: string | null,"at"?: string,"db_role"?: string,"id"?: string,"org_id"?: string,"outcome"?: string,"purpose"?: string,"recorder_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "vault_reads_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"worker_leases": {
                  Row: {
                    "acquired_at": string,"fencing_token": number,"holder": string,"holder_info": NonNullable<Json>,"lease_until": string,"name": string,"released_at": string | null,"renewed_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "acquired_at": string,"fencing_token": number,"holder": string,"holder_info"?: NonNullable<Json>,"lease_until": string,"name": string,"released_at"?: string | null,"renewed_at": string
                  }
                  Update: {
                    "acquired_at"?: string,"fencing_token"?: number,"holder"?: string,"holder_info"?: NonNullable<Json>,"lease_until"?: string,"name"?: string,"released_at"?: string | null,"renewed_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"worker_state": {
                  Row: {
                    "check_requested_at": string | null,"heartbeat_db_at": string | null,"id": number,"last_cameras_round_at": string | null,"last_devices_round_at": string | null,"last_heartbeat": string | null,"progress_done": number,"progress_total": number,"run_finished_at": string | null,"run_started_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "check_requested_at"?: string | null,"heartbeat_db_at"?: string | null,"id": number,"last_cameras_round_at"?: string | null,"last_devices_round_at"?: string | null,"last_heartbeat"?: string | null,"progress_done"?: number,"progress_total"?: number,"run_finished_at"?: string | null,"run_started_at"?: string | null
                  }
                  Update: {
                    "check_requested_at"?: string | null,"heartbeat_db_at"?: string | null,"id"?: number,"last_cameras_round_at"?: string | null,"last_devices_round_at"?: string | null,"last_heartbeat"?: string | null,"progress_done"?: number,"progress_total"?: number,"run_finished_at"?: string | null,"run_started_at"?: string | null
                  }
                  Relationships: [
                    
                  ]
                }
          }
          Views: {
            "camera_endpoints": {
                  Row: {
                    "camera_id": string | null,"camera_ip": string | null,"location_id": string | null,"org_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                           "camera_id"?: string | null,"camera_ip"?: string | null,"location_id"?: string | null,"org_id"?: string | null
                         }
                        Update: {
                           "camera_id"?: string | null,"camera_ip"?: string | null,"location_id"?: string | null,"org_id"?: string | null
                         }
                        Relationships: [
                    {
      foreignKeyName: "cameras_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "cameras_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "cameras_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "cameras_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"location_hierarchy": {
                  Row: {
                    "cluster_code": string | null,"cluster_id": string | null,"cluster_name": string | null,"code": string | null,"kind": string | null,"location_id": string | null,"name": string | null,"org_id": string | null,"region_code": string | null,"region_id": string | null,"region_name": string | null,"unassigned": boolean | null
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "locations_cluster_fk"
      columns: ["cluster_id","org_id"]
isOneToOne: false
      referencedRelation: "clusters"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "locations_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"location_status": {
                  Row: {
                    "cameras_down": number | null,"cameras_live": number | null,"cameras_monitoring_off": number | null,"cameras_recorder_unreachable": number | null,"cameras_stale": number | null,"cameras_total": number | null,"cameras_unknown": number | null,"location_id": string | null,"nvr_checked_at": string | null,"nvr_down_since": string | null,"nvr_stale": boolean | null,"nvr_status": string | null,"org_id": string | null,"recorders_down": number | null,"recorders_monitoring_off": number | null,"recorders_total": number | null,"recorders_unknown": number | null,"recorders_up": number | null
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "locations_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"recorder_endpoints": {
                  Row: {
                    "host": string | null,"http_port": number | null,"location_id": string | null,"monitoring_enabled": boolean | null,"org_id": string | null,"recorder_id": string | null,"rtsp_port": number | null,"username": string | null
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "recorders_asset_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: true
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "recorders_asset_location_fk"
      columns: ["recorder_id","location_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","location_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"recorder_status": {
                  Row: {
                    "checked_at": string | null,"down_since": string | null,"location_id": string | null,"monitoring_enabled": boolean | null,"name": string | null,"org_id": string | null,"recorder_id": string | null,"stale": boolean | null,"status": string | null
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "recorders_asset_fk"
      columns: ["recorder_id","org_id"]
isOneToOne: true
      referencedRelation: "assets"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "recorders_asset_location_fk"
      columns: ["recorder_id","location_id"]
isOneToOne: false
      referencedRelation: "assets"
      referencedColumns: ["id","location_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_hierarchy"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "location_status"
      referencedColumns: ["location_id","org_id"]
    },{
      foreignKeyName: "recorders_location_fk"
      columns: ["location_id","org_id"]
isOneToOne: false
      referencedRelation: "locations"
      referencedColumns: ["id","org_id"]
    }
                  ]
                }
          }
          Functions: {
            "access_aal2_of":
{ Args: { "p_claims": Json }; Returns: boolean
                           },
"access_admin_lock":
{ Args: { "p_org": string }; Returns: undefined
                           },
"access_ancestry":
{ Args: { "p_id": string,"p_kind": string,"p_org": string }; Returns: {
              "asset_id": string,"camera_id": string,"cluster_id": string,"location_id": string,"recorder_id": string,"region_id": string
            }[]
                           },
"access_asset_set":
{ Args: { "p_assets": (string)[],"p_clusters": (string)[],"p_locations": (string)[],"p_org": string,"p_org_wide": boolean,"p_recorders": (string)[],"p_regions": (string)[] }; Returns: string[]
                           },
"access_assets_for":
{ Args: { "p_aal2": boolean,"p_at": string,"p_caps": (string)[],"p_ignore_status": boolean,"p_user": string }; Returns: string[]
                           },
"access_bump_version":
{ Args: { "p_user": string }; Returns: number
                           },
"access_bump_versions":
{ Args: { "p_people": (string)[] }; Returns: number
                           },
"access_caller_aal2":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"access_camera_set":
{ Args: { "p_cameras": (string)[],"p_clusters": (string)[],"p_locations": (string)[],"p_org": string,"p_org_wide": boolean,"p_recorders": (string)[],"p_regions": (string)[] }; Returns: string[]
                           },
"access_cameras_for":
{ Args: { "p_aal2": boolean,"p_at": string,"p_caps": (string)[],"p_ignore_status": boolean,"p_user": string }; Returns: string[]
                           },
"access_catalogue_probe_test":
{ Args: { "p_org": string }; Returns: Json
                           },
"access_check_actor":
{ Args: { "p_actor": string,"p_org": string }; Returns: undefined
                           },
"access_check_grantor":
{ Args: { "p_actor": string,"p_org": string,"p_reason": string,"p_spec": Json,"p_user": string }; Returns: undefined
                           },
"access_check_manager":
{ Args: { "p_actor": string,"p_org": string,"p_user": string }; Returns: Database["public"]['Enums']["user_role"]
                           },
"access_check_password_reset":
{ Args: { "p_actor": string,"p_org": string,"p_user": string }; Returns: undefined
                           },
"access_check_people_admin":
{ Args: { "p_actor": string,"p_new_role": Database["public"]['Enums']["user_role"],"p_org": string,"p_user": string }; Returns: undefined
                           },
"access_check_spec":
{ Args: { "p_org": string,"p_spec": Json }; Returns: undefined
                           },
"access_expiring":
{ Args: { "p_org": string,"p_within": string }; Returns: {
              "capability": string,"grant_id": string,"org_id": string,"scope_id": string,"scope_kind": string,"user_id": string,"valid_until": string
            }[]
                           },
"access_grant_summary":
{ Args: { "p_org": string }; Returns: {
              "assets": number,"cameras": number,"capability": string,"clusters": number,"locations": number,"next_expiry": string,"organization_wide": boolean,"recorders": number,"regions": number,"user_id": string
            }[]
                           },
"access_grants_eval":
{ Args: { "p_aal2": boolean,"p_at": string,"p_ignore_status": boolean,"p_mfa_enforced": boolean,"p_user": string }; Returns: {
              "area": string,"capability": string,"org_id": string,"scope_id": string,"scope_kind": string
            }[]
                           },
"access_grants_of":
{ Args: { "p_aal2": boolean,"p_at": string,"p_ignore_status": boolean,"p_user": string }; Returns: {
              "area": string,"capability": string,"org_id": string,"scope_id": string,"scope_kind": string
            }[]
                           },
"access_items":
{ Args: { "p_at": string,"p_cap": string,"p_org": string,"p_specs": Json }; Returns: {
              "item_id": string,"label": string
            }[]
                           },
"access_legacy_camera_ids":
{ Args: { "p_ignore_status"?: boolean,"p_user": string }; Returns: string[]
                           },
"access_legacy_device_ids":
{ Args: { "p_ignore_status"?: boolean,"p_user": string }; Returns: string[]
                           },
"access_legacy_store_grants":
{ Args: { "p_ignore_status": boolean,"p_user": string }; Returns: string[]
                           },
"access_legacy_store_ids":
{ Args: { "p_ignore_status"?: boolean,"p_user": string }; Returns: string[]
                           },
"access_location_expand":
{ Args: { "p_clusters": (string)[],"p_locations": (string)[],"p_org": string,"p_regions": (string)[] }; Returns: string[]
                           },
"access_location_set":
{ Args: { "p_clusters": (string)[],"p_locations": (string)[],"p_org": string,"p_org_wide": boolean,"p_regions": (string)[] }; Returns: string[]
                           },
"access_locations_for":
{ Args: { "p_aal2": boolean,"p_at": string,"p_caps": (string)[],"p_ignore_status": boolean,"p_user": string }; Returns: string[]
                           },
"access_lock_person":
{ Args: { "p_expected": number,"p_org": string,"p_user": string }; Returns: number
                           },
"access_merge_plan":
{ Args: { "p_from": string,"p_now": string,"p_rows": Json,"p_until": string }; Returns: Record<string, unknown>
                           },
"access_merge_window":
{ Args: { "p_new_from": string,"p_new_until": string,"p_old_from": string,"p_old_until": string }; Returns: Record<string, unknown>
                           },
"access_migrate_legacy":
{ Args: { "p_force"?: boolean,"p_run": string,"p_users"?: (string)[] }; Returns: number
                           },
"access_migrate_legacy_test":
{ Args: { "p_force"?: boolean,"p_run": string,"p_users"?: (string)[] }; Returns: number
                           },
"access_owner_only":
{ Args: Record<PropertyKey, never>; Returns: (string)[]
                           },
"access_put_grant":
{ Args: { "p_actor": string,"p_needs_review": boolean,"p_org": string,"p_reason": string,"p_source": string,"p_spec": Json,"p_user": string }; Returns: Record<string, unknown>
                           },
"access_review_keep":
{ Args: { "p_actor": string,"p_grant_ids": (string)[],"p_note"?: string,"p_org": string }; Returns: number
                           },
"access_review_self_confirm":
{ Args: { "p_actor": string,"p_grant_ids": (string)[],"p_org": string,"p_reason": string }; Returns: number
                           },
"access_scope_covers":
{ Args: { "p_held_id": string,"p_held_kind": string,"p_id": string,"p_kind": string,"p_org": string }; Returns: boolean
                           },
"access_session_capabilities":
{ Args: { "p_claims": Json,"p_mfa_enforced": boolean,"p_user": string }; Returns: string[]
                           },
"access_target_ancestry":
{ Args: { "p_org": string,"p_targets": Json }; Returns: {
              "cluster_id": string,"id": string,"kind": string,"location_id": string,"recorder_id": string,"region_id": string
            }[]
                           },
"access_teardown_test_org_people":
{ Args: { "p_org": string }; Returns: number
                           },
"access_twin_violations":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"address_space_global":
{ Args: { "p_org": string }; Returns: string
                           },
"agent_auth":
{ Args: { "p_endpoint": string,"p_secret_hash": string }; Returns: {
              "generation": number,"in_grace": boolean,"ok": boolean,"org_id": string,"rotation_due": boolean
            }[]
                           },
"agent_authenticate":
{ Args: { "p_endpoint": string,"p_secret_hash": string }; Returns: Json
                           },
"agent_branding_asset":
{ Args: { "p_endpoint": string,"p_secret_hash": string,"p_sha256": string }; Returns: Json
                           },
"agent_branding_desired":
{ Args: { "p_endpoint": string,"p_secret_hash": string }; Returns: Json
                           },
"agent_branding_report":
{ Args: { "p_endpoint": string,"p_report": Json,"p_secret_hash": string }; Returns: Json
                           },
"agent_checkin":
{ Args: { "p_agent_version": string,"p_doc"?: Json,"p_doc_sha256"?: string,"p_doc_size"?: number,"p_endpoint": string,"p_journal": string,"p_kind"?: string,"p_secret_hash": string,"p_seq": number }; Returns: Json
                           },
"agent_enrol":
{ Args: { "p_agent_version": string,"p_computer_name": string,"p_form_factor"?: string,"p_location_code"?: string,"p_os_caption"?: string,"p_secret_hash": string,"p_token_hash": string }; Returns: Json
                           },
"agent_fleet_artifact":
{ Args: { "p_endpoint": string,"p_secret_hash": string,"p_sha256": string }; Returns: Json
                           },
"agent_fleet_exchange":
{ Args: { "p_endpoint": string,"p_has_keys": boolean,"p_key_ids"?: (string)[],"p_reports": Json,"p_secret_hash": string }; Returns: Json
                           },
"agent_hash_equal":
{ Args: { "p_a": string,"p_b": string }; Returns: boolean
                           },
"agent_rotate":
{ Args: { "p_endpoint": string,"p_new_hash": string,"p_secret_hash": string }; Returns: Json
                           },
"any_cctv_camera_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"any_grant_cluster_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"any_grant_location_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"any_grant_region_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"apply_access_change":
{ Args: { "p_actor": string,"p_changes": Json,"p_expected_version"?: number,"p_org": string,"p_user": string }; Returns: Json
                           },
"asset_sync_endpoints":
{ Args: { "p_asset": string }; Returns: undefined
                           },
"audit_guard_status":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"audit_purge_test_org":
{ Args: { "p_org": string }; Returns: number
                           },
"auth_event_record":
{ Args: { "p_actor": string,"p_detail": Json,"p_email": string,"p_email_hash": string,"p_event": string,"p_ip": string,"p_user": string,"p_user_agent": string }; Returns: string
                           },
"auth_events_guard_status":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"auth_session_end":
{ Args: { "p_session": string,"p_user": string }; Returns: boolean
                           },
"branding_asset_archive":
{ Args: { "p_actor": string,"p_asset": string,"p_org": string }; Returns: boolean
                           },
"branding_asset_create":
{ Args: { "p_actor": string,"p_data_b64": string,"p_family": string,"p_format": string,"p_height": number,"p_name": string,"p_org": string,"p_removed"?: (string)[],"p_sha256": string,"p_width": number }; Returns: Json
                           },
"branding_check_admin":
{ Args: { "p_actor": string,"p_id": string,"p_kind": string,"p_org": string }; Returns: undefined
                           },
"branding_effective_preview":
{ Args: { "p_actor": string,"p_org": string,"p_scope_id": string,"p_scope_kind": string }; Returns: {
              "current_policy_id": string,"current_policy_name": string,"current_scope_kind": string,"endpoint_id": string,"endpoint_name": string,"location_code": string,"location_name": string,"wins": boolean
            }[]
                           },
"branding_endpoints_under":
{ Args: { "p_id": string,"p_kind": string,"p_org": string }; Returns: string[]
                           },
"branding_may_view":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"branding_policy_publish":
{ Args: { "p_actor": string,"p_mode": string,"p_name": string,"p_note"?: string,"p_org": string,"p_policy": string,"p_saver": string,"p_scope_id": string,"p_scope_kind": string,"p_secure": boolean,"p_slideshow": (string)[],"p_style": string,"p_timeout_sec": number,"p_wallpaper": string }; Returns: Json
                           },
"branding_policy_withdraw":
{ Args: { "p_actor": string,"p_org": string,"p_policy": string,"p_reason": string }; Returns: boolean
                           },
"branding_readback_problem":
{ Args: { "p_rb": Json,"p_version": string }; Returns: string
                           },
"branding_resolve_set":
{ Args: { "p_endpoint"?: string,"p_org": string }; Returns: {
              "endpoint_id": string,"policy_id": string,"scope_kind": string,"version_id": string
            }[]
                           },
"branding_scope_ok":
{ Args: { "p_id": string,"p_kind": string,"p_org": string }; Returns: boolean
                           },
"branding_scope_rank":
{ Args: { "p_kind": string }; Returns: number
                           },
"branding_settings_set":
{ Args: { "p_actor": string,"p_org": string,"p_target_sec": number }; Returns: boolean
                           },
"branding_status_endpoints":
{ Args: { "p_endpoint"?: string,"p_policy"?: string }; Returns: {
              "endpoint_id": string,"endpoint_name": string,"last_checkin_at": string,"location_code": string,"location_name": string,"mode": string,"next_checkin_sec": number,"policy_id": string,"policy_name": string,"reason": string,"received_at": string,"scope_kind": string,"staged_at": string,"state": string,"state_at": string,"verified_at": string,"version": number,"version_id": string
            }[]
                           },
"branding_status_sessions":
{ Args: { "p_endpoint"?: string,"p_policy"?: string }; Returns: {
              "attempts": number,"drift": boolean,"endpoint_id": string,"endpoint_name": string,"location_code": string,"observed_at": string,"policy_id": string,"reason": string,"session_id": number,"session_kind": string,"state": string,"state_at": string,"user_sid": string,"verified_at": string,"version_id": string
            }[]
                           },
"branding_utc":
{ Args: { "p": string }; Returns: string
                           },
"camera_group_rule_members":
{ Args: { "p_groups"?: (string)[],"p_org": string }; Returns: {
              "camera_id": string,"group_id": string
            }[]
                           },
"camera_merge":
{ Args: { "p_actor"?: string,"p_duplicate": string,"p_keep": string,"p_org": string }; Returns: Json
                           },
"camera_remap":
{ Args: { "p_actor"?: string,"p_at"?: string,"p_camera": string,"p_channel": number,"p_org": string,"p_recorder": string }; Returns: string
                           },
"cameras_monitoring_off":
{ Args: { "p_ids": (string)[] }; Returns: string[]
                           },
"cameras_with_capability":
{ Args: { "p_cap": string,"p_ids": (string)[] }; Returns: string[]
                           },
"capability_asset_ids":
{ Args: { "p_cap": string }; Returns: string[]
                           },
"capability_camera_ids":
{ Args: { "p_cap": string }; Returns: string[]
                           },
"capability_location_ids":
{ Args: { "p_cap": string }; Returns: string[]
                           },
"cctv_visible_group_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"change_person_role":
{ Args: { "p_actor": string,"p_expected_version"?: number,"p_org": string,"p_role": Database["public"]['Enums']["user_role"],"p_user": string }; Returns: Json
                           },
"create_person":
{ Args: { "p_actor": string,"p_email": string,"p_full_name": string,"p_location"?: string,"p_org": string,"p_role": Database["public"]['Enums']["user_role"],"p_user": string }; Returns: string
                           },
"credential_purpose_allowed":
{ Args: { "p_purpose": string,"p_role": string }; Returns: boolean
                           },
"current_org_id":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"current_user_role":
{ Args: Record<PropertyKey, never>; Returns: Database["public"]['Enums']["user_role"]
                           },
"discovery_apply":
{ Args: { "p_actor"?: string,"p_findings"?: Json,"p_ops": Json,"p_org": string,"p_recorder": string,"p_to_reconcile"?: number }; Returns: Json
                           },
"endpoint_age_test":
{ Args: { "p_endpoint": string,"p_org": string,"p_seconds": number,"p_token": string }; Returns: undefined
                           },
"endpoint_request_rotation":
{ Args: { "p_actor": string,"p_endpoint": string,"p_org": string }; Returns: boolean
                           },
"endpoint_revoke":
{ Args: { "p_actor": string,"p_endpoint": string,"p_org": string,"p_reason": string }; Returns: boolean
                           },
"endpoint_token_create":
{ Args: { "p_actor": string,"p_label"?: string,"p_location"?: string,"p_org": string,"p_token_hash": string,"p_valid_hours"?: number }; Returns: string
                           },
"endpoint_token_revoke":
{ Args: { "p_actor": string,"p_org": string,"p_token": string }; Returns: boolean
                           },
"endpoint_tokens_list":
{ Args: { "p_actor": string,"p_org": string }; Returns: {
              "created_at": string,"created_by": string,"created_by_name": string,"expires_at": string,"id": string,"label": string,"location_code": string,"location_id": string,"location_name": string,"revoked_at": string,"used_at": string,"used_by_endpoint": string
            }[]
                           },
"fleet_action_capability":
{ Args: { "p_action": string }; Returns: string
                           },
"fleet_approval_record":
{ Args: { "p_acknowledged": boolean,"p_decision": string,"p_note"?: string,"p_rollout": string,"p_subject": string }; Returns: Json
                           },
"fleet_artifact_archive":
{ Args: { "p_actor": string,"p_artifact": string,"p_org": string }; Returns: boolean
                           },
"fleet_artifact_create":
{ Args: { "p_action": string,"p_data_b64": string,"p_definition": Json,"p_definition_sha256": string,"p_description": string,"p_family": string,"p_file_name": string,"p_name": string,"p_org": string,"p_package_type": string,"p_risk": string,"p_rollback_family"?: string,"p_sha256": string,"p_ticket": string }; Returns: Json
                           },
"fleet_artifact_review":
{ Args: { "p_artifact": string,"p_decision": string,"p_note"?: string }; Returns: boolean
                           },
"fleet_audit":
{ Args: { "p_action": string,"p_actor": string,"p_detail": Json,"p_org": string,"p_rollout": string }; Returns: undefined
                           },
"fleet_caller_admin":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"fleet_caller_signed_in_at":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"fleet_capabilities":
{ Args: Record<PropertyKey, never>; Returns: (string)[]
                           },
"fleet_check_author":
{ Args: { "p_action": string,"p_actor": string,"p_org": string }; Returns: undefined
                           },
"fleet_check_author_aal":
{ Args: { "p_aal2": boolean,"p_action": string,"p_actor": string,"p_org": string }; Returns: undefined
                           },
"fleet_fail":
{ Args: { "p_code": string,"p_details"?: Json,"p_message": string }; Returns: Json
                           },
"fleet_key_decide":
{ Args: { "p_decision": string,"p_key_id": string }; Returns: Json
                           },
"fleet_key_owner_restore":
{ Args: { "p_key_id": string,"p_org": string,"p_reason": string }; Returns: Json
                           },
"fleet_may_operate":
{ Args: { "p_rollout": string }; Returns: boolean
                           },
"fleet_may_view":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"fleet_now_ms":
{ Args: Record<PropertyKey, never>; Returns: number
                           },
"fleet_ns_lock":
{ Args: { "p_ns": string,"p_org": string }; Returns: {
              "event_seq": number,
"ns": string,
"org_id": string,
"rollout_seq": number
            }
                          SetofOptions: {
        from: "*"
        to: "fleet_store_ns"
        isOneToOne: true
        isSetofReturn: false
      } },
"fleet_required_approvals":
{ Args: { "p_risk": string }; Returns: number
                           },
"fleet_risk_rank":
{ Args: { "p_risk": string }; Returns: number
                           },
"fleet_rollout_claim":
{ Args: { "p_rollout": string,"p_subject": string }; Returns: boolean
                           },
"fleet_rollout_confirmation":
{ Args: { "p_rollout": string }; Returns: Json
                           },
"fleet_signer_key_publish":
{ Args: { "p_key_id": string,"p_old_not_after"?: string,"p_org": string,"p_rotation"?: Json,"p_x": string,"p_y": string }; Returns: Json
                           },
"fleet_signer_key_revoke":
{ Args: { "p_key_id": string,"p_message": Json,"p_org": string }; Returns: boolean
                           },
"fleet_signer_keys":
{ Args: { "p_key_id": string }; Returns: Json
                           },
"fleet_signer_prepare":
{ Args: { "p_job": string,"p_lease_token": string,"p_org": string }; Returns: Json
                           },
"fleet_signer_store":
{ Args: { "p_command_id": string,"p_envelope": string,"p_job": string,"p_key_id": string,"p_lease_token": string,"p_not_after": string,"p_org": string,"p_signature": string }; Returns: Json
                           },
"fleet_store_apply":
{ Args: { "p_changes": Json,"p_ns": string,"p_org": string }; Returns: Json
                           },
"fleet_store_commit":
{ Args: { "p_changes": Json,"p_ns": string,"p_org": string }; Returns: Json
                           },
"fleet_store_lease":
{ Args: { "p_holder": string,"p_name": string,"p_now": number,"p_ns": string,"p_org": string,"p_ttl": number }; Returns: Json
                           },
"fleet_store_lease_core":
{ Args: { "p_holder": string,"p_name": string,"p_now": number,"p_ns": string,"p_org": string,"p_ttl": number }; Returns: Json
                           },
"fleet_store_next_seq":
{ Args: { "p_ns": string,"p_org": string }; Returns: number
                           },
"fleet_store_read":
{ Args: { "p_arg"?: Json,"p_ns": string,"p_op": string,"p_org": string }; Returns: Json
                           },
"fleet_target_preview":
{ Args: { "p_action": string,"p_scope_ids": (string)[],"p_scope_kind": string }; Returns: {
              "agent_version": string,"allowed": boolean,"computer_name": string,"endpoint_id": string,"fleet_ready": boolean,"last_checkin_at": string,"location_id": string,"location_name": string,"reason": string
            }[]
                           },
"fleet_token_hash":
{ Args: { "p_token": string }; Returns: string
                           },
"fleet_upload_ticket":
{ Args: { "p_action": string,"p_sha256": string }; Returns: string
                           },
"fleet_visible_targets":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"fleet_worker_inbox":
{ Args: { "p_fencing_token": number,"p_lease_name": string,"p_limit"?: number,"p_org": string }; Returns: Json
                           },
"fleet_worker_open_requests":
{ Args: { "p_fencing_token": number,"p_lease_name": string,"p_org": string }; Returns: Json
                           },
"fleet_worker_orgs":
{ Args: { "p_fencing_token": number,"p_lease_name": string }; Returns: string[]
                           },
"fleet_worker_prune":
{ Args: { "p_fencing_token": number,"p_lease_name": string }; Returns: number
                           },
"fleet_worker_reports_done":
{ Args: { "p_done": Json,"p_fencing_token": number,"p_lease_name": string,"p_org": string }; Returns: number
                           },
"fleet_worker_request_close":
{ Args: { "p_fencing_token": number,"p_ids": (string)[],"p_lease_name": string,"p_org": string }; Returns: number
                           },
"fleet_worker_request_open":
{ Args: { "p_fencing_token": number,"p_idempotency_key": string,"p_job": string,"p_kind": string,"p_lease_name": string,"p_org": string,"p_token": string }; Returns: string
                           },
"fleet_worker_snapshot":
{ Args: { "p_fencing_token": number,"p_lease_name": string,"p_org": string }; Returns: Json
                           },
"fleet_worker_store":
{ Args: { "p_arg": Json,"p_fencing_token": number,"p_lease_name": string,"p_ns": string,"p_op": string,"p_org": string }; Returns: Json
                           },
"function_privileges":
{ Args: Record<PropertyKey, never>; Returns: {
              "args": string,"grantees": (string)[],"name": string,"search_path": string,"security_definer": boolean
            }[]
                           },
"grant_access":
{ Args: { "p_actor"?: string,"p_expected_version"?: number,"p_grants": Json,"p_org": string,"p_reason"?: string,"p_user": string }; Returns: Json
                           },
"grant_platform_owner_all":
{ Args: { "p_actor"?: string,"p_org": string,"p_user": string }; Returns: number
                           },
"group_member_counts":
{ Args: { "p_cap"?: string }; Returns: {
              "cameras": number,"group_id": string
            }[]
                           },
"group_rule_members":
{ Args: { "p_group"?: string }; Returns: {
              "camera_id": string,"group_id": string
            }[]
                           },
"has_capability":
{ Args: { "p_cap": string }; Returns: boolean
                           },
"has_capability_for":
{ Args: { "p_cap": string,"p_id": string,"p_kind": string }; Returns: boolean
                           },
"has_capability_for_user":
{ Args: { "p_aal2"?: boolean,"p_cap": string,"p_id": string,"p_kind": string,"p_user": string }; Returns: boolean
                           },
"housekeeping_task_name":
{ Args: { "p_task": string }; Returns: string
                           },
"inventory_affected_people":
{ Args: { "p_id": string,"p_kind": string,"p_org": string }; Returns: (string)[]
                           },
"inventory_apply_proposals":
{ Args: { "p_actor"?: string,"p_items": Json,"p_org": string }; Returns: Json
                           },
"inventory_archive":
{ Args: { "p_actor"?: string,"p_id": string,"p_kind": string,"p_org": string }; Returns: Json
                           },
"inventory_check_admin":
{ Args: { "p_actor": string,"p_org": string }; Returns: undefined
                           },
"inventory_devices_import":
{ Args: { "p_actor": string,"p_apply"?: boolean,"p_org": string,"p_rows": Json }; Returns: Json
                           },
"inventory_effective_snapshot":
{ Args: { "p_at"?: string,"p_org": string }; Returns: {
              "assets": (string)[],"cameras": (string)[],"capability": string,"locations": (string)[],"user_id": string
            }[]
                           },
"inventory_ensure_placeholders":
{ Args: { "p_count": number,"p_location": string,"p_org": string,"p_recorder": string }; Returns: Json
                           },
"inventory_import_apply":
{ Args: { "p_actor": string,"p_org": string,"p_plan": Json }; Returns: Json
                           },
"inventory_import_run":
{ Args: { "p_actor": string,"p_org": string,"p_plan": Json,"p_stamp": string }; Returns: Json
                           },
"inventory_import_stamp":
{ Args: { "p_org": string }; Returns: string
                           },
"inventory_move_cluster":
{ Args: { "p_actor"?: string,"p_cluster": string,"p_org": string,"p_region": string }; Returns: Json
                           },
"inventory_move_location":
{ Args: { "p_actor"?: string,"p_cluster": string,"p_location": string,"p_org": string }; Returns: Json
                           },
"inventory_propose_hierarchy":
{ Args: { "p_org": string }; Returns: {
              "code": string,"existing_cluster_id": string,"existing_region_id": string,"location_id": string,"proposed_cluster_code": string,"proposed_region_code": string,"state": string,"zone": string
            }[]
                           },
"inventory_purge_test_org":
{ Args: { "p_org": string }; Returns: Json
                           },
"inventory_refresh_statistics":
{ Args: Record<PropertyKey, never>; Returns: undefined
                           },
"inventory_remap_effects":
{ Args: { "p_camera": string,"p_from": string,"p_org": string,"p_to": string }; Returns: undefined
                           },
"inventory_require_test_org":
{ Args: { "p_org": string }; Returns: undefined
                           },
"inventory_restore":
{ Args: { "p_actor"?: string,"p_id": string,"p_kind": string,"p_org": string }; Returns: Json
                           },
"inventory_stale_name_scan":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"it_view_asset_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"it_view_endpoint_asset_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"it_view_location_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"it_view_recorder_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"media_session_close":
{ Args: { "p_sid": string }; Returns: boolean
                           },
"media_session_create":
{ Args: { "p_aal2"?: boolean,"p_cameras": (string)[],"p_connect_sec"?: number,"p_kind": string,"p_max_sec"?: number,"p_org": string,"p_streams"?: (string)[],"p_user": string }; Returns: {
              "camera_id": string,"sid": string
            }[]
                           },
"media_session_create_fast":
{ Args: { "p_camera": string,"p_day_min": number,"p_hour_min": number,"p_max_sec"?: number,"p_org": string,"p_stream": string,"p_user": string }; Returns: {
              "refused": string,"sid": string,"used_day_min": number,"used_hour_min": number
            }[]
                           },
"media_session_create_live":
{ Args: { "p_cameras": (string)[],"p_client"?: string,"p_max": number,"p_org": string,"p_release"?: (string)[],"p_streams": (string)[],"p_user": string }; Returns: {
              "camera_id": string,"paused": boolean,"sid": string
            }[]
                           },
"media_session_fast_charge":
{ Args: { "m": Omit<Database["public"]['Tables']["media_sessions"]['Row'], Database["public"]['Tables']["media_sessions"]['ComputedFields']> }; Returns: number
                           },
"media_session_fast_span":
{ Args: { "p_stream": string }; Returns: number
                           },
"media_session_finish":
{ Args: { "p_media_sec": number,"p_sid": string }; Returns: boolean
                           },
"media_session_login_check":
{ Args: { "p_sid": string }; Returns: {
              "decision": string,"until": string
            }[]
                           },
"media_session_login_refused":
{ Args: { "p_sid": string }; Returns: boolean
                           },
"media_session_login_report":
{ Args: { "p_hash"?: string,"p_kind": string,"p_sid": string }; Returns: string
                           },
"media_session_open":
{ Args: { "p_camera": string,"p_kind": string,"p_sid": string,"p_stream": string,"p_user": string }; Returns: {
              "expires_at": string,"kind": string,"ok": boolean,"reason": string,"stream": string
            }[]
                           },
"media_session_problem":
{ Args: { "m": Omit<Database["public"]['Tables']["media_sessions"]['Row'], Database["public"]['Tables']["media_sessions"]['ComputedFields']> }; Returns: string
                           },
"media_session_target_problem":
{ Args: { "p_aal2": boolean,"p_asset": string,"p_camera": string,"p_kind": string,"p_org": string,"p_user": string }; Returns: string
                           },
"media_sessions_age_test":
{ Args: { "p_seconds": number,"p_sid": string }; Returns: undefined
                           },
"media_sessions_held_live":
{ Args: { "p_fresh_sec"?: number,"p_org": string,"p_user": string }; Returns: string[]
                           },
"media_sessions_live_open":
{ Args: { "p_fresh_sec"?: number,"p_org": string,"p_user": string }; Returns: {
              "stream": string
            }[]
                           },
"media_sessions_prune":
{ Args: { "p_keep"?: string,"p_org"?: string,"p_unopened_keep"?: string }; Returns: number
                           },
"media_sessions_recheck_budget":
{ Args: Record<PropertyKey, never>; Returns: number
                           },
"media_sessions_release_live":
{ Args: { "p_org": string,"p_sids": (string)[],"p_user": string }; Returns: number
                           },
"media_sessions_revalidate":
{ Args: { "p_org": string,"p_users": (string)[] }; Returns: number
                           },
"media_sessions_revoke_user":
{ Args: { "p_org": string,"p_reason": string,"p_user": string }; Returns: number
                           },
"media_sessions_still_valid":
{ Args: { "p_sids": (string)[] }; Returns: {
              "reason": string,"sid": string
            }[]
                           },
"mfa_code_attempt_begin":
{ Args: { "p_user": string }; Returns: Json
                           },
"mfa_code_attempt_end":
{ Args: { "p_outcome": string,"p_user": string }; Returns: undefined
                           },
"mfa_code_claim":
{ Args: { "p_hash": string,"p_user": string }; Returns: boolean
                           },
"mfa_code_lock_clear":
{ Args: { "p_actor": string,"p_org": string,"p_reason": string,"p_user": string }; Returns: boolean
                           },
"mfa_code_lock_minutes":
{ Args: { "p_lockouts": number }; Returns: number
                           },
"mfa_code_lock_owner_clear":
{ Args: { "p_org": string,"p_reason": string,"p_user": string }; Returns: boolean
                           },
"mfa_code_lock_record":
{ Args: { "p_failures": number,"p_for_good": boolean,"p_lockouts": number,"p_org": string,"p_user": string }; Returns: undefined
                           },
"mfa_code_locks":
{ Args: { "p_org": string }; Returns: {
              "failures": number,"for_good": boolean,"locked_until": string,"user_id": string
            }[]
                           },
"mfa_default_enforced":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"mfa_enforced":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"mfa_enforced_for_user":
{ Args: { "p_user": string }; Returns: boolean
                           },
"mfa_enrolment_events":
{ Args: { "p_org": string }; Returns: {
              "enrolled_at": string,"enrolled_ip": string,"user_id": string
            }[]
                           },
"mfa_factor_people":
{ Args: { "p_org": string }; Returns: {
              "factors": number,"user_id": string
            }[]
                           },
"mon_age_test":
{ Args: { "p_org": string,"p_seconds": number }; Returns: undefined
                           },
"mon_caller_admin":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"mon_check_save":
{ Args: { "p_asset": string,"p_close_after": number,"p_enabled": boolean,"p_freshness_sec": number,"p_interval_sec": number,"p_kind": string,"p_open_after": number,"p_params": Json,"p_timeout_ms": number }; Returns: string
                           },
"mon_dashboard":
{ Args: { "p_limit"?: number,"p_location"?: string,"p_offset"?: number,"p_state"?: string }; Returns: Json
                           },
"mon_dependency_set":
{ Args: { "p_child": string,"p_parent": string }; Returns: boolean
                           },
"mon_location_uplink":
{ Args: { "p_location": string }; Returns: string
                           },
"mon_may_manage":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"mon_purge_test":
{ Args: { "p_limit"?: number,"p_org": string }; Returns: number
                           },
"mon_require_manage":
{ Args: { "p_id": string,"p_kind": string,"p_noun": string }; Returns: undefined
                           },
"mon_scope_assets":
{ Args: { "p_id": string,"p_kind": string,"p_org": string }; Returns: string[]
                           },
"mon_window_active":
{ Args: { "p_at": string,"p_ends": string,"p_from": string,"p_kind": string,"p_minutes": number,"p_start": string,"p_starts": string,"p_tz": string,"p_until": string,"p_weekdays": (number)[] }; Returns: boolean
                           },
"mon_window_cancel":
{ Args: { "p_id": string,"p_note"?: string }; Returns: boolean
                           },
"mon_window_create":
{ Args: { "p_duration_minutes": number,"p_ends_at": string,"p_include_dependants": boolean,"p_kind": string,"p_reason": string,"p_scope_id": string,"p_scope_kind": string,"p_start_time": string,"p_starts_at": string,"p_timezone": string,"p_valid_from": string,"p_valid_until": string,"p_weekdays": (number)[] }; Returns: string
                           },
"mon_window_visible":
{ Args: { "p_id": string,"p_kind": string }; Returns: boolean
                           },
"mon_windows_list":
{ Args: { "p_include_ended"?: boolean }; Returns: {
              "active_now": boolean,"cancelled_at": string,"created_at": string,"created_by": string,"duration_minutes": number,"ends_at": string,"expires_at": string,"id": string,"include_dependants": boolean,"kind": string,"reason": string,"scope_id": string,"scope_kind": string,"start_time": string,"starts_at": string,"timezone": string,"valid_from": string,"valid_until": string,"weekdays": (number)[]
            }[]
                           },
"mon_worker_apply":
{ Args: { "p_fencing_token": number,"p_lease_name": string,"p_org": string,"p_payload": Json }; Returns: Json
                           },
"mon_worker_orgs":
{ Args: { "p_fencing_token": number,"p_lease_name": string }; Returns: (string)[]
                           },
"mon_worker_prune":
{ Args: { "p_fencing_token": number,"p_lease_name": string,"p_org"?: string }; Returns: Json
                           },
"mon_worker_snapshot":
{ Args: { "p_fencing_token": number,"p_lease_name": string,"p_org": string }; Returns: Json
                           },
"monitor_apply_results":
{ Args: { "p_fencing_token": number,"p_lease": string,"p_org": string,"p_results": Json,"p_threshold": number }; Returns: undefined
                           },
"monitor_heartbeat":
{ Args: { "p_at": string,"p_fencing_token": number,"p_lease": string }; Returns: number
                           },
"monitor_mark_round":
{ Args: { "p_at": string,"p_fencing_token": number,"p_kind": string,"p_lease": string }; Returns: undefined
                           },
"monitor_record_gap":
{ Args: { "p_fencing_token": number,"p_from": string,"p_lease": string,"p_to": string }; Returns: undefined
                           },
"monitor_request_check":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"monitor_run_finished":
{ Args: { "p_at": string,"p_fencing_token": number,"p_lease": string }; Returns: undefined
                           },
"monitor_run_progress":
{ Args: { "p_done": number,"p_fencing_token": number,"p_lease": string,"p_total": number }; Returns: undefined
                           },
"monitor_run_started":
{ Args: { "p_at": string,"p_fencing_token": number,"p_lease": string,"p_total": number }; Returns: undefined
                           },
"monitor_save_camera_ips":
{ Args: { "p_fencing_token": number,"p_lease": string,"p_org": string,"p_rows": Json }; Returns: number
                           },
"monitor_stale_after_minutes":
{ Args: Record<PropertyKey, never>; Returns: number
                           },
"monitor_stop_targets":
{ Args: { "p_ids": (string)[],"p_org": string,"p_type": string }; Returns: undefined
                           },
"my_access_summary":
{ Args: Record<PropertyKey, never>; Returns: {
              "asset_ids": (string)[],"camera_ids": (string)[],"capability": string,"cluster_ids": (string)[],"covered_location_ids": (string)[],"location_ids": (string)[],"organization_wide": boolean,"recorder_camera_ids": (string)[],"recorder_ids": (string)[],"region_ids": (string)[]
            }[]
                           },
"my_session_status":
{ Args: Record<PropertyKey, never>; Returns: {
              "aal2": boolean,"has_factor": boolean,"last_auth_at": string,"mfa_enforced": boolean,"privileged": boolean,"session_id": string,"signed_in_at": string
            }[]
                           },
"network_address_conflicts":
{ Args: { "p_org": string }; Returns: {
              "asset_id": string,"host": string,"location_id": string,"other_location_id": string,"status": string
            }[]
                           },
"network_validate_address":
{ Args: { "p_asset": string,"p_host": string,"p_org": string }; Returns: string
                           },
"nvr_login_current":
{ Args: { "p_org": string,"p_recorder": string,"p_version": string }; Returns: {
              "attempt_path": string | null,
"attempt_until": string | null,
"ever_ok_at": string | null,
"last_network_at": string | null,
"last_ok_at": string | null,
"last_refused_at": string | null,
"last_refused_path": string | null,
"last_video_at": string | null,
"level": number,
"org_id": string,
"outcome": string | null,
"recorder_id": string,
"refusals": (string)[],
"refused_until": string | null,
"unexplained": (string)[],
"unexplained_cameras": (string)[],
"unexplained_hash": string | null,
"updated_at": string,
"version": string
            }
                          SetofOptions: {
        from: "*"
        to: "nvr_login_state"
        isOneToOne: true
        isSetofReturn: false
      } },
"nvr_login_gate":
{ Args: { "p_claim"?: boolean,"p_fresh_sec"?: number,"p_path": string,"p_recorders": (string)[] }; Returns: {
              "baselined": boolean,"claimed": boolean,"decision": string,"level": number,"recorder_id": string,"until": string,"version": string
            }[]
                           },
"nvr_login_path_ok":
{ Args: { "p_path": string }; Returns: boolean
                           },
"nvr_login_report":
{ Args: { "p_base_sec"?: number,"p_max_sec"?: number,"p_outcome": string,"p_path": string,"p_recorder": string,"p_version": string }; Returns: {
              "applied": boolean,"level": number,"outcome": string,"until": string
            }[]
                           },
"nvr_login_state_age_test":
{ Args: { "p_recorder": string,"p_seconds": number }; Returns: undefined
                           },
"nvr_login_try_again":
{ Args: { "p_actor": string,"p_org": string,"p_recorder": string }; Returns: Json
                           },
"nvr_login_version":
{ Args: { "p_recorder": string }; Returns: string
                           },
"ops_health_status":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"preview_access_change":
{ Args: { "p_at"?: string,"p_changes": Json,"p_org": string,"p_sample"?: number,"p_user": string }; Returns: Json
                           },
"preview_hierarchy_change":
{ Args: { "p_id": string,"p_kind": string,"p_new_parent": string,"p_org": string }; Returns: Json
                           },
"preview_hierarchy_proposals":
{ Args: { "p_items": Json,"p_org": string }; Returns: Json
                           },
"privilege_violations":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"privilege_violations_selftest":
{ Args: Record<PropertyKey, never>; Returns: (string)[]
                           },
"rate_limit_clear":
{ Args: { "p_key": string }; Returns: undefined
                           },
"rate_limit_hit":
{ Args: { "p_key": string,"p_limit": number,"p_window_sec": number }; Returns: {
              "allowed": boolean,"hits": number,"reset_at": string
            }[]
                           },
"rate_limit_prune":
{ Args: { "p_keep"?: string }; Returns: number
                           },
"rate_limit_state":
{ Args: { "p_key": string,"p_window_sec": number }; Returns: {
              "hits": number,"last_hit_at": string,"reset_at": string
            }[]
                           },
"rate_limit_window_start":
{ Args: { "p_at": string,"p_window_sec": number }; Returns: string
                           },
"recorder_credential_read":
{ Args: { "p_actor"?: string,"p_purpose": string,"p_recorder": string }; Returns: string
                           },
"recorder_credential_status":
{ Args: { "p_org": string,"p_recorder": string }; Returns: Json
                           },
"recorder_delete_credential":
{ Args: { "p_recorder": string }; Returns: undefined
                           },
"recorder_primary_of":
{ Args: { "p_location": string }; Returns: string
                           },
"recorder_read_credential":
{ Args: { "p_recorder": string }; Returns: string
                           },
"recorder_save":
{ Args: { "p_actor"?: string,"p_expected_channels"?: number,"p_host": string,"p_http_port": number,"p_location": string,"p_name"?: string,"p_org": string,"p_recorder": string,"p_rtsp_port": number,"p_username": string }; Returns: string
                           },
"recorder_save_login":
{ Args: { "p_actor": string,"p_clock_offset_sec": number,"p_expected_channels": number,"p_host": string,"p_http_port": number,"p_location": string,"p_name": string,"p_org": string,"p_recorder": string,"p_rtsp_port": number,"p_secret": string,"p_username": string }; Returns: string
                           },
"recorder_secret_equals":
{ Args: { "p_actor": string,"p_org": string,"p_recorder": string,"p_secret": string }; Returns: boolean
                           },
"recorder_set_monitoring":
{ Args: { "p_actor"?: string,"p_enabled": boolean,"p_org": string,"p_reason": string,"p_recorder": string }; Returns: Json
                           },
"recorder_set_monitoring_bulk":
{ Args: { "p_actor": string,"p_enabled": boolean,"p_org": string,"p_reason": string,"p_scope": string,"p_scope_id": string }; Returns: Json
                           },
"recorder_store_credential":
{ Args: { "p_actor": string,"p_org": string,"p_recorder": string,"p_secret": string }; Returns: string
                           } |
{ Args: { "p_recorder": string,"p_secret": string }; Returns: string
                           },
"replace_user_grants":
{ Args: { "p_actor"?: string,"p_capabilities": (string)[],"p_expected_version"?: number,"p_grants": Json,"p_org": string,"p_reason"?: string,"p_scope_kinds": (string)[],"p_user": string }; Returns: Json
                           },
"report_effective_asset_ids":
{ Args: { "p_at"?: string,"p_cap": string,"p_ignore_status"?: boolean,"p_user": string }; Returns: string[]
                           },
"report_effective_camera_ids":
{ Args: { "p_at"?: string,"p_cap": string,"p_ignore_status"?: boolean,"p_user": string }; Returns: string[]
                           },
"revoke_grant":
{ Args: { "p_actor"?: string,"p_expected_version"?: number,"p_grant_ids": (string)[],"p_org": string,"p_reason"?: string,"p_user": string }; Returns: Json
                           },
"revoke_user_sessions":
{ Args: { "p_org": string,"p_user": string }; Returns: undefined
                           } |
{ Args: { "p_user": string }; Returns: undefined
                           },
"security_mfa_overview":
{ Args: Record<PropertyKey, never>; Returns: {
              "enforced": boolean,"off_at": string,"opted_out": boolean,"org_id": string,"reason": string,"slug": string
            }[]
                           },
"security_set_mfa":
{ Args: { "p_actor": string,"p_enforced": boolean,"p_org": string,"p_reason"?: string }; Returns: Json
                           },
"security_settings_set_mfa_test":
{ Args: { "p_mfa_enforced": boolean,"p_org": string }; Returns: undefined
                           },
"security_settings_set_test":
{ Args: { "p_org": string,"p_service_role_credential_reads": boolean }; Returns: undefined
                           },
"security_unlocked_organizations":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"service_caller_role":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"service_role_grants":
{ Args: Record<PropertyKey, never>; Returns: {
              "column_name": string,"grantee": string,"privilege": string,"relation": string
            }[]
                           },
"service_role_may_read_credentials":
{ Args: { "p_org": string }; Returns: boolean
                           },
"set_person_active":
{ Args: { "p_active": boolean,"p_actor": string,"p_org": string,"p_user": string }; Returns: boolean
                           },
"sign_in_delay_sec":
{ Args: { "p_failures": number }; Returns: number
                           },
"sign_in_finish":
{ Args: { "p_ip_key"?: string,"p_key": string,"p_outcome": string }; Returns: undefined
                           },
"sign_in_gate":
{ Args: { "p_ip_key"?: string,"p_ip_limit"?: number,"p_key": string }; Returns: {
              "allowed": boolean,"reason": string,"wait_sec": number
            }[]
                           },
"status_reasons":
{ Args: { "p_ids": (string)[],"p_type": string }; Returns: {
              "reason": string,"target_id": string
            }[]
                           },
"status_rollups":
{ Args: { "p_cap"?: string }; Returns: {
              "cameras_live": number,"cameras_not_checked": number,"cameras_off": number,"cameras_offline": number,"cameras_recorder_unreachable": number,"cameras_stale": number,"cameras_total": number,"level": string,"node_id": string,"recorders_down": number,"recorders_not_checked": number,"recorders_off": number,"recorders_stale": number,"recorders_total": number,"recorders_up": number
            }[]
                           },
"targets_uptime":
{ Args: { "p_ids": (string)[],"p_now"?: string,"p_org": string,"p_type": string,"p_window": string }; Returns: {
              "target_id": string,"uptime_pct": number
            }[]
                           },
"test_fixtures_enabled":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"test_org_allowed":
{ Args: { "p_demo"?: boolean,"p_org": string }; Returns: boolean
                           },
"test_org_require":
{ Args: { "p_demo": boolean,"p_org": string }; Returns: undefined
                           },
"vault_reads_prune":
{ Args: { "p_keep"?: string }; Returns: number
                           },
"wifi_inventory":
{ Args: Record<PropertyKey, never>; Returns: {
              "asset_id": string,"asset_type": string,"assigned_profile_id": string,"capability_discovered_at": string,"down_since": string,"enabled": boolean,"firmware": string,"last_checked_at": string,"last_inventory_at": string,"lifecycle_state": string,"location_code": string,"location_id": string,"location_name": string,"mac": string,"management_ip": string,"management_mode": string,"model": string,"name": string,"role": string,"serial": string,"status": string,"vendor": string
            }[]
                           },
"worker_acquire_lease":
{ Args: { "p_holder": string,"p_holder_info"?: Json,"p_name": string,"p_ttl_sec"?: number }; Returns: {
              "acquired": boolean,"fencing_token": number,"lease_until": string,"retry_after_ms": number
            }[]
                           },
"worker_fence":
{ Args: { "p_lease": string,"p_token": number }; Returns: undefined
                           },
"worker_fence_global":
{ Args: { "p_lease": string,"p_token": number }; Returns: undefined
                           },
"worker_fence_org":
{ Args: { "p_lease": string,"p_org": string,"p_token": number }; Returns: undefined
                           },
"worker_lease_forget_test":
{ Args: Record<PropertyKey, never>; Returns: number
                           },
"worker_lease_set_until_test":
{ Args: { "p_name": string,"p_offset_ms": number }; Returns: undefined
                           },
"worker_release_lease":
{ Args: { "p_fencing_token": number,"p_holder": string,"p_name": string }; Returns: boolean
                           },
"worker_renew_lease":
{ Args: { "p_fencing_token": number,"p_holder": string,"p_name": string,"p_ttl_sec"?: number }; Returns: {
              "lease_until": string,"renewed": boolean
            }[]
                           }
          }
          Enums: {
            "device_type": "nvr"|"server"|"attendance"|"footfall"|"other"|"sdwan_edge"|"switch"|"access_point"|"router"|"ups"|"printer"|"desktop"|"laptop"|"windows_pc","user_role": "user"|"operator"|"manager"|"admin"|"platform_owner"
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "graphql_public": {
          Enums: {
            
          }
        },"public": {
          Enums: {
            "device_type": ["nvr", "server", "attendance", "footfall", "other", "sdwan_edge", "switch", "access_point", "router", "ups", "printer", "desktop", "laptop", "windows_pc"],"user_role": ["user", "operator", "manager", "admin", "platform_owner"]
          }
        }
} as const

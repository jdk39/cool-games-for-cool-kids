variable "region" {
  description = "AWS region"
  type        = string
  default     = "us-east-2"
}

variable "project_name" {
  description = "Prefix and name"
  type        = string
  default     = "coolgames"
}

variable "profile" {
  description = "AWS profile"
  type        = string
  default     = "ja898"
}

variable "instance_state" {
  description = "Turn EC2s on/off"
  type = string
  default = "running"
}
# Terraform instructions

In variables.tf, change profile's default to your username. (A role made specifically for terraform would be appropriate here in the future.)

Run 'aws login --profile {your username}'

Make sure you have CDed into the terraform folder!

To spin up the website, run 'terraform apply -auto-approve' and click on the link it outputs
To wind down the website, run 'terraform apply -var="instance_state=stopped" -auto-approve && terraform destroy -auto-approve'

Both commands can take some time, this is normal

## Terraform-generated plan

- Start instances
- Create 2 EIPs for the public EC2s
- Create 2 EIPs to attach to the NAT gateway
- Create public-alb
- Create HTTP and HTTPS listeners for the alb
- Create NAT gateway with EIPs attached
- Create an updated route to the NAT in each private rtb

## To-do:

- Terraform can't see everything we have in AWS, so terraform apply may build duplicates
    - Terraform remembers what it builds, so this problem only comes up when we add new resources that cost money. Adding new components of the VPC is permanently on the to-do list.
- Fill out references.tf
    - Some ARNs and IDs are hardcoded throughout main.tf
    - Would be better if all hardcoded IDs were organized on one file; if something meant to be permanent is accidentally deleted, it's less of a hassle to change the code this way